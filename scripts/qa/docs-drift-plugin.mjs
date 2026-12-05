// The plugin drift rules of docs-drift.mjs, as pure functions: S7.3 (each plugin command runs the
// CLI through the wrapper and names only real commands and flags), S7.4 (the tidegap skill names only real commands, flags,
// slash commands and tools, and every slash command), K22 (the skill states four facts in their sections), K24 (no
// example output path under a protected home folder) and K25 (the skill's line cap). Each takes file texts and code values and returns the list of
// problems; docs-drift.mjs reads the files and the built modules. Tests:
// docs-drift-plugin.test.mjs (node --test).

// A tool-shaped name: a tool prefix and a snake_case rest, unless the rest ends like a field
// (`task_id`, `result_path`) or the name is a parameter of a tool (`retry_delay`).
const TOOL_NAME_RE = /\b((?:get|recommend|schedule|check|cancel|expedite|update|postpone|reply|retry)_[a-z_]+|tidegap_[a-z]+)\b/g;
const FIELD_SUFFIX_RE = /_(id|at|kind|g|path|for|pct|source)$/;

/** Tool name -> its parameter names, from TOOL_SURFACE. */
const toolParams = (core) => new Map(core.TOOL_SURFACE.map((t) => [t.name, new Set(t.params.map((p) => p.name))]));
const isParam = (tools, name) => [...tools.values()].some((ps) => ps.has(name));

/**
 * S7.4: every `tidegap <command>` and its flags, every /tidegap:<name> and every tool-shaped name
 * in the skill exist, and the skill names every slash command. `commands` is the CLI's command map (keys like "queue add"), `unknownFlags`
 * returns the `{ cmd, flag }` entries of the skill that the CLI lacks, and `slashCommands` lists
 * the file names (without `.md`) in the plugin's commands folder. A skill that names no slash
 * command or no tool fails, so the rule never passes on nothing.
 */
export function skillNameProblems({ text, core, commands, unknownFlags, slashCommands }) {
  const bad = unknownFlags().map((b) => `tidegap ${b.cmd} ${b.flag}`);
  const top = new Set([...commands.keys()].map((k) => k.split(" ")[0]));
  for (const m of text.matchAll(/`tidegap ([a-z][a-z-]*)/g)) if (!top.has(m[1])) bad.push(`unknown command tidegap ${m[1]}`);
  const slash = [...new Set([...text.matchAll(/\/tidegap:([a-z][a-z-]*)/g)].map((m) => m[1]))];
  if (slash.length === 0) bad.push("the skill names no /tidegap: slash command");
  for (const name of slash) if (!slashCommands.includes(name)) bad.push(`unknown slash command /tidegap:${name}`);
  if (slash.length > 0) for (const name of slashCommands) if (!slash.includes(name)) bad.push(`the skill does not name /tidegap:${name}`);
  const tools = toolParams(core);
  const named = [...new Set([...text.matchAll(TOOL_NAME_RE)].map((m) => m[1]))].filter((n) => !FIELD_SUFFIX_RE.test(n) && !isParam(tools, n));
  if (named.length === 0) bad.push("the skill names no tool");
  for (const name of named) if (!tools.has(name)) bad.push(`unknown tool ${name}`);
  return bad;
}

export const WRAPPER = 'sh "${CLAUDE_PLUGIN_ROOT}/scripts/tidegap"';

// A call of the CLI: `tidegap <args>` (not `/tidegap ...` or `@tidegap/...`), or the wrapper's
// `.../scripts/tidegap" <args>`, not a Python `from tidegap import`. An argument is
// a placeholder, a bracketed option, a quoted string or a bare word; the call ends at a pipe, `;`,
// `&`, `#`, a redirect, a heredoc, a `)` or a backtick, and at an em dash (prose after a listed command).
const CLI_CALL_RE = /(?:(?<![\w/@.-])(?<!\b(?:from|import)\s+)tidegap(?!\s+import\b)|\/scripts\/tidegap")((?:\s+(?:<[^>]+>|\[[^\]]+\]|"[^"]*"|'[^']*'|[^\s|#;&<>—)`]+))*)/g;

/**
 * `{ line, words, flags }` for each CLI call in the code spans and fenced code blocks of `text`:
 * `words` are its arguments, `flags` the `--flag` names among them (also inside `[...]`).
 */
export function cliCalls(text) {
  const lineAt = (i) => text.slice(0, i).split("\n").length;
  const spans = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) spans.push([m[1], lineAt(m.index)]);
  for (const m of text.matchAll(/```[a-z]*\n([\s\S]*?)```/g)) {
    const first = lineAt(m.index) + 1;
    m[1].split("\n").forEach((l, i) => spans.push([l, first + i]));
  }
  const calls = [];
  for (const [span, line] of spans) {
    for (const m of span.matchAll(CLI_CALL_RE)) {
      const words = m[1].trim().split(/\s+/).filter(Boolean);
      if (words.length > 0) calls.push({ line, words, flags: m[1].match(/(?<=[\s[])--[a-z][a-z-]*/g) ?? [] });
    }
  }
  return calls;
}

/** The longest command of `commands` (the CLI's map, keys like "queue add") that `words` start with. */
export function commandOf(commands, words) {
  return [...commands.keys()].sort((a, b) => b.length - a.length).find((k) => words.slice(0, k.split(" ").length).join(" ") === k);
}

/** True when the command's options `opts` take `flag`: listed, a --no- form of one, --help or --version. */
export const knownFlag = (opts, flag) => opts.includes(flag) || (flag.startsWith("--no-") && opts.includes(`--${flag.slice(5)}`)) || flag === "--help" || flag === "--version";

/**
 * The CLI calls in `text` that name no command of `commands`, or a flag that command lacks, as
 * `<line> <problem>`. A call of a command group alone or with only options (`tidegap queue`,
 * `tidegap channels --help`) or of no word (`tidegap --version`) is not one.
 */
export function cliCallProblems(text, commands) {
  const groups = new Set([...commands.keys()].map((k) => k.split(" ")[0]));
  const bad = [];
  for (const { line, words, flags } of cliCalls(text)) {
    if (!/^[a-z]/.test(words[0])) continue;
    const cmd = commandOf(commands, words);
    if (!cmd) {
      if (!groups.has(words[0]) || (words.length > 1 && /^[a-z]/.test(words[1]))) bad.push(`${line} unknown command tidegap ${words.slice(0, 2).join(" ")}`);
      continue;
    }
    for (const flag of flags) if (!knownFlag(commands.get(cmd), flag)) bad.push(`${line} tidegap ${cmd} ${flag}`);
  }
  return bad;
}

/**
 * S7.3: each plugin command file (`files`: `{ name, text }`) runs the CLI through WRAPPER, and
 * every CLI call in it names a real command and real flags. No file fails, so the rule never
 * passes on nothing.
 */
export function commandCliProblems({ files, commands }) {
  if (files.length === 0) return ["no plugin command file found"];
  const bad = [];
  for (const { name, text } of files) {
    if (!text.includes(WRAPPER)) bad.push(`${name}: no call of the wrapper ${WRAPPER}`);
    bad.push(...cliCallProblems(text, commands).map((p) => `${name}:${p}`));
  }
  return bad;
}

/**
 * Both-way difference of a documented list and the code's; an empty side is a problem too. With
 * `ordered`, the same items in another order are a problem as well.
 */
export function listProblems(where, got, want, codeName, { ordered = false } = {}) {
  if (got.length === 0) return [`${where}: the list is empty`];
  if (want.length === 0) return [`no ${codeName} found in the code`];
  const bad = [];
  const twice = got.filter((x, i) => got.indexOf(x) !== i);
  if (twice.length > 0) bad.push(`${where}: listed twice: ${twice.join(" ")}`);
  const missing = want.filter((x) => !got.includes(x));
  if (missing.length > 0) bad.push(`${where}: in ${codeName} but not on the page: ${missing.join(" ")}`);
  const extra = got.filter((x) => !want.includes(x));
  if (extra.length > 0) bad.push(`${where}: on the page but not in ${codeName}: ${extra.join(" ")}`);
  if (ordered && bad.length === 0 && got.join(" ") !== want.join(" ")) bad.push(`${where}: not in the order of ${codeName}: ${want.join(" ")}`);
  return bad;
}

/**
 * The text under the exact `heading` line (`## X` or `### X`) to the next heading of the same or a
 * higher level; a `#` line in a code fence is no heading. Undefined when the heading is missing.
 */
export function headingSection(text, heading) {
  const level = /^#+/.exec(heading)[0].length;
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trimEnd() === heading);
  if (at < 0) return undefined;
  const rest = lines.slice(at + 1);
  const ends = new RegExp(`^#{1,${level}} `);
  let fenced = false;
  const end = rest.findIndex((l) => {
    if (/^\s*(```|~~~)/.test(l)) fenced = !fenced;
    return !fenced && ends.test(l);
  });
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

/**
 * Sentences of `t` with whitespace folded. A sentence ends at `.`, `!` or `?` followed by a space
 * and a capital letter or a backtick, except after `e.g.`, `i.e.`, `etc.` and `vs.`; `;` ends none.
 */
export const sentences = (t) => t.replace(/\s+/g, " ").split(/(?<!\b(?:e\.g|i\.e|etc|vs)\.)(?<=[.!?]) (?=[A-Z`])/);
const spans = (t) => [...t.replace(/\s+/g, " ").matchAll(/`([^`]+)`/g)].map((m) => m[1]);

const CLAUDE_CODE = "### Claude Code with the Tidegap plugin";

/**
 * K22: the skill states four facts, each in its own section, so a fact that moves or goes fails.
 * "## What Tidegap is" has one sentence with "one run of one runner" whose one-word code spans are
 * `runners`; "## When a task runs" says `--not-before` is "not a run time"; the Claude Code
 * sub-section of "## How the result comes back" quotes the notice line `renderNoticeBlock` prints
 * for one task and has `--wake`, `tidegap queue wait` and `tidegap queue events` spans; "## Recurring
 * work: use Tidegap, not cron" has `--repeat` and each job repeat value of schedule_task (the enum
 * without none and quota_reset, as in K15).
 */
export function skillFactProblems({ text, file, runners, renderNoticeBlock, core }) {
  const bad = [];
  const section = (heading, within = text, where = file) => {
    const body = headingSection(within, heading);
    if (body === undefined) bad.push(`${where} has no "${heading}" section`);
    return body;
  };
  const what = section("## What Tidegap is");
  if (what !== undefined) {
    const hits = sentences(what).filter((t) => t.includes("one run of one runner"));
    if (hits.length !== 1) bad.push(`"## What Tidegap is": ${hits.length} sentences say "one run of one runner", want 1`);
    else bad.push(...listProblems('"## What Tidegap is" runner sentence', [...hits[0].matchAll(/`([^`\s]+)`/g)].map((m) => m[1]), [...(runners ?? [])], "QUEUE_ADD_RUNNERS"));
  }
  const runs = section("## When a task runs");
  if (runs !== undefined && !sentences(runs).some((t) => t.includes("`--not-before`") && t.includes("not a run time"))) {
    bad.push('"## When a task runs" has no sentence that says `--not-before` is "not a run time"');
  }
  const stub = { record: { taskId: "t-1", status: "completed", title: "stub" } };
  const rendered = typeof renderNoticeBlock === "function";
  const noticeLine = rendered ? (renderNoticeBlock([stub]).text.split("\n")[0] ?? "") : "";
  if (!rendered) bad.push("the CLI exports no renderNoticeBlock");
  else if (!noticeLine) bad.push("renderNoticeBlock prints no notice line for one task");
  else if (renderNoticeBlock([]).text !== "") bad.push("renderNoticeBlock prints text for no task");
  const back = section("## How the result comes back");
  const claude = back === undefined ? undefined : section(CLAUDE_CODE, back, '"## How the result comes back"');
  if (claude !== undefined) {
    const got = spans(claude);
    if (noticeLine && !got.includes(noticeLine)) bad.push(`"${CLAUDE_CODE}" does not quote the notice line \`${noticeLine}\``);
    for (const lead of ["--wake", "tidegap queue wait", "tidegap queue events"]) {
      if (!got.some((x) => x.startsWith(lead))) bad.push(`"${CLAUDE_CODE}" has no \`${lead}…\` span`);
    }
  }
  const repeating = section("## Recurring work: use Tidegap, not cron");
  const tool = core.TOOL_SURFACE.find((t) => t.name === "schedule_task");
  const repeats = [...new Set((tool?.params ?? []).filter((p) => p.name === "repeat").flatMap((p) => p.values ?? []))].filter((v) => v !== "none" && v !== "quota_reset");
  if (repeats.length === 0) bad.push("schedule_task repeat has no job values");
  if (repeating !== undefined) {
    const got = spans(repeating);
    for (const want of ["--repeat", ...repeats]) if (!got.includes(want)) bad.push(`"## Recurring work: use Tidegap, not cron" has no \`${want}\` span`);
  }
  return bad;
}

// An example output path: the token after `--output`, `--result-path`, `output_path` or `result_path`.
const OUTPUT_PATH_RE = /(?:--output|--result-path|\boutput_path\b|\bresult_path\b)[\s=:"'`]+([^\s"'`,)]+)/g;
// A concrete path starts at the root, the home folder or the current folder; `<abs-path>` is a placeholder.
const CONCRETE_RE = /^(?:\/|~\/|\$HOME\/|\$\{HOME\}\/|\.\.?\/)/;

/**
 * K24: no concrete example output path in `files` (`{ name, text }`) lies under a protected home
 * folder: `~/`, `$HOME/`, `${HOME}/`, `/Users/<name>/` or `/home/<name>/` followed by a `protectedDirs` entry
 * (PROTECTED_HOME_DIRS of the built core, matched without case). A rule that reads no concrete
 * path fails, so it never passes on nothing.
 */
export function examplePathProblems({ files, protectedDirs }) {
  const bad = [];
  if (protectedDirs.length === 0) return ["no PROTECTED_HOME_DIRS found in the code"];
  const dirs = protectedDirs.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const guarded = new RegExp(`^(?:~|\\$HOME|\\$\\{HOME\\}|/Users/[^/]+|/home/[^/]+)/(?:${dirs})(?:/|$)`, "i");
  let concrete = 0;
  for (const { name, text } of files) {
    text.split("\n").forEach((line, i) => {
      for (const m of line.matchAll(OUTPUT_PATH_RE)) {
        if (!CONCRETE_RE.test(m[1])) continue;
        concrete++;
        if (guarded.test(m[1])) bad.push(`${name}:${i + 1} example path ${m[1]} is under a protected folder`);
      }
    });
  }
  if (concrete === 0) bad.push("no concrete example output path found in the plugin files and READMEs");
  return bad;
}

export const SKILL_MAX_LINES = 260;

/** K25: the skill has at most SKILL_MAX_LINES lines (a final newline ends the last line, it adds none). */
export function skillLengthProblems({ text, file }) {
  const lines = text.replace(/\n$/, "").split("\n").length;
  return lines > SKILL_MAX_LINES ? [`${file} has ${lines} lines, the cap is ${SKILL_MAX_LINES}`] : [];
}
