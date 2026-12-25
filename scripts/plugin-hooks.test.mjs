// Tests for the Claude Code plugin hooks prompt-hint.sh, cron-guard.sh
// (jobs U14, R30-R32, AE13, AE14, and the queue add runner rule),
// session-notice.sh, session-wake.sh and session-start.sh, the CLI
// finder find-cli.sh they share (batch 39 U7-U9, R10, R11, AE6), and the
// wrapper scripts/tidegap that the commands and the skill run. Pipes hook JSON
// into each script with /bin/sh and an empty environment, so no network and
// no real config: the notice and wake hooks get a temp HOME and a stub `tidegap`.
// Run: node --test scripts/plugin-hooks.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = join(ROOT, "packages/claude-code-plugin");
const HINT = join(PLUGIN, "hooks/prompt-hint.sh");
const GUARD = join(PLUGIN, "hooks/cron-guard.sh");
const NOTICE = join(PLUGIN, "hooks/session-notice.sh");
const WAKE = join(PLUGIN, "hooks/session-wake.sh");
const START = join(PLUGIN, "hooks/session-start.sh");
const WRAPPER = join(PLUGIN, "scripts/tidegap");

/** The 0.32.0 cron guard, kept verbatim: the guard must answer every input here byte for byte as it does. */
const OLD_GUARD = join(ROOT, "scripts/fixtures/cron-guard-0.32.0.sh");

/** Run a hook script with `input` on stdin; returns exit code, stdout and wall time in ms. */
function runOnce(script, input, env = {}) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync("/bin/sh", [script], { input, env: { PATH: "/usr/bin:/bin", ...env } });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (script === GUARD) {
    const old = spawnSync("/bin/sh", [OLD_GUARD], { input, env: { PATH: "/usr/bin:/bin", ...env } });
    const view = (x) => ({ code: x.status, stdout: x.stdout.toString("latin1"), stderr: x.stderr.toString("latin1") });
    assert.deepEqual(view(r), view(old), `the guard differs from 0.32.0: ${String(input).slice(0, 300)}`);
  }
  return { code: r.status, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8"), ms };
}

/**
 * As `runOnce`. The cron guard runs twice, with its early exit and with the
 * full parse only (TIDEGAP_GUARD_FULL=1), and both must answer the same, so
 * every guard case in this file also checks the early exit.
 */
function run(script, input) {
  const r = runOnce(script, input);
  if (script === GUARD) {
    const full = runOnce(script, input, { TIDEGAP_GUARD_FULL: "1" });
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: full.code, stdout: full.stdout }, `early exit differs from the full parse: ${input.slice(0, 300)}`);
  }
  return r;
}

const prompt = (text) => JSON.stringify({ session_id: "abc12345", cwd: "/tmp/cron-tools", hook_event_name: "UserPromptSubmit", prompt: text });
const bash = (command, mode) =>
  JSON.stringify({ session_id: "abc12345", cwd: "/tmp", permission_mode: mode, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "x" } });

function hint(text) {
  const r = run(HINT, prompt(text));
  assert.equal(r.code, 0, text);
  return r.stdout;
}

// With no mode given, the same command must also pass silently in bypassPermissions mode.
function guard(command, mode) {
  const r = run(GUARD, bash(command, mode));
  assert.equal(r.code, 0, command);
  if (mode === undefined) assert.equal(run(GUARD, bash(command, "bypassPermissions")).stdout, "", `bypassPermissions: ${command}`);
  return r.stdout;
}

const decision = (command, mode) => JSON.parse(guard(command, mode)).hookSpecificOutput.permissionDecision;

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

test("prompt hint: a cron request gets the Tidegap context line, as valid hook JSON (AE13)", () => {
  const out = hint("set up a cron that runs the tests every night");
  const json = JSON.parse(out);
  assert.equal(json.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  const ctx = json.hookSpecificOutput.additionalContext;
  assert.match(ctx, /Tidegap/);
  // The three R31 steps: propose, ask one question, then /tidegap:defer --repeat or tidegap jobs add.
  assert.match(ctx, /Propose it in one line/);
  assert.match(ctx, /ask one question/);
  assert.match(ctx, /\/tidegap:defer <task> --repeat/);
  assert.match(ctx, /tidegap jobs add --command/);
  assert.doesNotMatch(ctx, /schedule_task/);
  assert.match(ctx, /cron anyway/);
  assert.match(ctx, /22:00-08:00/);
  // Conditional: a one-off "later" task or a question about cron code is told to ignore it.
  assert.match(ctx, /not a one-off later task/);
  assert.match(ctx, /Otherwise ignore this note/);
});

test("prompt hint: every R30 phrase matches, English and Russian, any case", () => {
  for (const text of [
    "Schedule this for me",
    "do it every day at noon",
    "every night pull the logs",
    "Every morning summarize my inbox",
    "send me a daily digest",
    "a weekly report on the repo",
    "run the nightly build check",
    "an hourly health ping",
    "set up a cronjob for backups",
    "use crons for this",
    "check the build every 6 hours",
    "run it every 2h",
    "once a day ping the API",
    "at least once a day, check my mail and tell me what matters",
    "make it a recurring task",
    "add a CRON entry",
    "edit my crontab",
    "write a launchd plist",
    "launchctl load it",
    "a systemd timer for backups",
    "set up a job that cleans tmp",
    "каждый день проверяй почту",
    "Каждую ночь собирай логи",
    "запускай по расписанию",
    "добавь в крон",
    "настрой кронтаб",
    "проверяй раз в день",
    "каждое утро присылай сводку",
    "ежедневно собирай отчёт",
  ]) {
    assert.notEqual(hint(text), "", text);
  }
});

test("prompt hint: ordinary prompts get nothing (AE13)", () => {
  for (const text of [
    "fix the typo in README",
    "what is an acronym",
    "explain the micron unit",
    "refactor the scheduler module",
    "почини опечатку в README",
    "какая крона у дуба",
    "",
  ]) {
    assert.equal(hint(text), "", text);
  }
});

test("prompt hint: the cwd and other fields never trigger it, only the prompt", () => {
  assert.equal(run(HINT, JSON.stringify({ cwd: "/home/u/crontab-daily", prompt: "fix the typo" })).stdout, "");
  // An escaped quote inside the prompt does not end the match early.
  assert.notEqual(hint('rename "x" and then run it every day'), "");
});

test("prompt hint: malformed or empty input exits 0 with no output", () => {
  for (const input of ["", "not json", "{", '{"prompt": 42}', "\u0000ÿ"]) {
    const r = run(HINT, input);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
  }
});

test("prompt hint: a large pasted prompt still answers inside the budget", () => {
  const big = "lorem ipsum ".repeat(20000) + " every day";
  const r = run(HINT, prompt(big));
  assert.equal(r.code, 0);
  assert.ok(r.ms < 1000, `${r.ms} ms`);
});

test("cron guard: crontab edits ask with a reason naming Tidegap; crontab -l passes (AE14)", () => {
  for (const cmd of ["crontab -e", "crontab -r", "crontab /tmp/jobs.txt", 'echo "0 3 * * * x" | crontab -', "sudo crontab -e", "/usr/bin/crontab -e", "crontab", 'bash -c "crontab -e"', "crontab -l > /tmp/c && crontab /tmp/c", "sudo -u root crontab -e", "FOO=1 crontab -e", "command crontab /tmp/f", "xargs crontab < /tmp/f", "time crontab -r"]) {
    const json = JSON.parse(guard(cmd));
    assert.equal(json.hookSpecificOutput.hookEventName, "PreToolUse", cmd);
    assert.equal(json.hookSpecificOutput.permissionDecision, "ask", cmd);
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /Tidegap/, cmd);
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /tidegap jobs add/, cmd);
  }
  for (const cmd of ["crontab -l", "crontab -l | grep backup", "crontab -l 2>/dev/null", "crontab -u bob -l", "man crontab", "ls ~/crontab-notes"]) {
    assert.equal(guard(cmd), "", cmd);
  }
});

test("cron guard: launchctl load|bootstrap and systemctl --user enable ask; other subcommands pass", () => {
  for (const cmd of ["launchctl load ~/Library/LaunchAgents/x.plist", "launchctl bootstrap gui/501 x.plist", "systemctl --user enable x.timer", "systemctl --user enable --now x.timer", "systemctl enable --user x.timer"]) {
    assert.equal(JSON.parse(guard(cmd)).hookSpecificOutput.permissionDecision, "ask", cmd);
  }
  for (const cmd of ["launchctl list", "launchctl print gui/501", "systemctl --user status x", "systemctl --user disable x.timer", "systemctl status cron", "systemctl enable x.timer"]) {
    assert.equal(guard(cmd), "", cmd);
  }
});

test("cron guard: an agent-authored command job or secret asks; other tidegap jobs commands pass (KD10)", () => {
  for (const cmd of ["tidegap jobs add --command 'x' --daily", "tidegap jobs add --title t --daily --command=x", "tidegap jobs edit job_1 --command 'y'", "tidegap jobs add --file job.json", "tidegap jobs secrets set X", "cd /tmp && tidegap jobs add --title 'a | b' --command z --daily", "npx -y @tidegap/cli jobs add --command x --daily", "npx @tidegap/cli@0.20.0 jobs secrets set X"]) {
    const json = JSON.parse(guard(cmd));
    assert.equal(json.hookSpecificOutput.permissionDecision, "ask", cmd);
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /authored by the user/, cmd);
  }
  for (const cmd of ["tidegap jobs list", "tidegap jobs", "tidegap jobs add --title t --daily --prompt 'summarize'", "tidegap jobs show job_1", "tidegap jobs secrets list", "git commit -m 'run crontab later'"]) {
    assert.equal(guard(cmd), "", cmd);
  }
});

test("cron guard: quoted, split or variable jobs words still ask, as for queue add", () => {
  for (const cmd of [
    "tidegap jobs 'add' --command x --daily",
    'tidegap jobs "add" --command x --daily',
    "tidegap 'jobs' add --command x --daily",
    '"tidegap" jobs add --command x --daily',
    "tidegap jobs add --comm'and' x --daily",
    "tidegap jobs add --'file' job.json",
    "tidegap jobs \\\nadd --command x --daily",
    "c=add; tidegap jobs $c --command x --daily",
    "$TG jobs add --command x --daily",
    "tidegap jobs 'edit' job_1 --command y",
    "tidegap jobs 'secrets' set X",
    'tidegap jobs secrets "set" X',
    "tidegap jobs secrets $verb X",
  ]) {
    const json = JSON.parse(guard(cmd));
    assert.equal(json.hookSpecificOutput.permissionDecision, "ask", cmd);
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /authored by the user/, cmd);
  }
  for (const cmd of ["tidegap jobs 'list'", "tidegap 'jobs' add --title t --daily --prompt 'summarize'", "tidegap jobs $c --prompt x", "tidegap jobs secrets 'list'"]) {
    assert.equal(guard(cmd), "", cmd);
  }
});

test("cron guard: a double quote inside a word or a substituted binary does not split the words", () => {
  for (const [cmd, reason] of [
    ['tidegap jobs add --comm"and" x --daily', /authored by the user/],
    ['tidegap jobs a"d"d --command x', /authored by the user/],
    ['tidegap jobs secrets s"et" X', /authored by the user/],
    ["$(command -v tidegap) jobs add --command x --daily", /authored by the user/],
    ['node "$(command -v tidegap)" jobs secrets set X', /authored by the user/],
    ['tidegap queue add --run"ner" command --cwd /tmp --by 10m x', /shell command task/],
    ['tidegap queue a"dd" --runner command --cwd /tmp --by 10m x', /shell command task/],
    ["`command -v tidegap` queue add --runner command --by 10m x", /shell command task/],
  ]) {
    const json = JSON.parse(guard(cmd));
    assert.equal(json.hookSpecificOutput.permissionDecision, "ask", cmd);
    assert.match(json.hookSpecificOutput.permissionDecisionReason, reason, cmd);
  }
  for (const cmd of ['tidegap queue add --runner claude-code --title "say \\"hi\\"" --by 1h x', 'tidegap jobs "list"', 'echo "tidegap" > notes.txt']) {
    assert.equal(guard(cmd), "", cmd);
  }
});

test("cron guard: queue add with a runner other than an LLM runner asks, fail-closed", () => {
  for (const cmd of [
    "tidegap queue add --runner command --cwd /tmp --by 10m 'echo hello > /tmp/tg-hello.txt'",
    "tidegap queue add --runner=command --by 10m 'make test'",
    "tidegap queue add --runner 'command' --by 10m x",
    'tidegap queue add --runner "command" --by 10m x',
    "tidegap queue add --runner $R --by 10m x",
    'tidegap queue add --runner "$R" --by 10m x',
    'tidegap queue add --runner "$(echo command)" --by 10m x',
    "tidegap queue add --runner `echo command` --by 10m x",
    "tidegap queue add --by 10m --runner com\\mand x",
    "tidegap queue add --by 10m x --runner",
    "tidegap queue add --runner claude-code --by 1h x; tidegap queue add --runner command --by 1h y",
    "cd /tmp && npx @tidegap/cli queue add --runner command --by 1h 'ls'",
    // Quoted, continued or variable words still read as queue add.
    "tidegap queue 'add' --runner command --by 10m x",
    "tidegap 'queue' add --runner command --by 10m x",
    '"tidegap" queue add --runner command --by 10m x',
    "tidegap queue \\\nadd --runner command --by 10m x",
    "c=add; tidegap queue $c --runner command --by 10m x",
    "$TG queue add --runner command --by 10m x",
    "tidegap queue add --run'ner' command --by 10m x",
  ]) {
    const json = JSON.parse(guard(cmd));
    assert.equal(json.hookSpecificOutput.permissionDecision, "ask", cmd);
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /shell command task/, cmd);
  }
  for (const cmd of [
    "tidegap queue add --runner claude-code --cwd /tmp --by 1h 'review the diff'",
    "tidegap queue add --runner=anthropic --by 2h 'summarize'",
    "tidegap queue add --runner 'openai' --by 2h x",
    'tidegap queue add --runner "gemini" --by 2h x',
    "tidegap queue add --runner ollama --by 2h x",
    "tidegap queue add --by 2h 'summarize the notes'",
    "tidegap queue 'add' --runner claude-code --by 1h x",
    "tidegap queue list --runner command",
    "tidegap queue wait t-1 --timeout 1m",
  ]) {
    assert.equal(guard(cmd), "", cmd);
  }
});

test("cron guard: the plugin's wrapper asks like tidegap; a prompt on stdin passes (AE4)", () => {
  for (const [cmd, reason] of [
    ["sh \"/p/scripts/tidegap\" queue add --runner command --by 2h 'ls'", /shell command task/],
    ["sh \"/p/scripts/tidegap\" jobs add --command 'ls' --daily", /authored by the user/],
    ["sh \"${CLAUDE_PLUGIN_ROOT}/scripts/tidegap\" queue add --runner=command --by 2h ls", /shell command task/],
    ["sh '/p q/scripts/tidegap' jobs add --file job.json", /authored by the user/],
  ]) {
    const json = JSON.parse(guard(cmd));
    assert.equal(json.hookSpecificOutput.permissionDecision, "ask", cmd);
    assert.match(json.hookSpecificOutput.permissionDecisionReason, reason, cmd);
  }
  for (const cmd of [
    "sh \"/p/scripts/tidegap\" queue add --by 2h - <<'TIDEGAP_TEXT'\nsummarize the README\nTIDEGAP_TEXT",
    "sh \"/p/scripts/tidegap\" jobs add --prompt - --daily --window 22:00-08:00 <<'TIDEGAP_TEXT'\ncheck new issues\nTIDEGAP_TEXT",
    "sh \"/p/scripts/tidegap\" queue add --runner claude-code --by 2h -",
    "sh \"/p/scripts/tidegap\" queue show t-1",
  ]) {
    assert.equal(guard(cmd), "", cmd);
  }
});

test("cron guard: the reasons point at the plugin's commands and the CLI, never at an MCP tool", () => {
  for (const cmd of ["crontab -e", "tidegap jobs add --command x --daily", "tidegap queue add --runner command --by 1h x"]) {
    const reason = JSON.parse(guard(cmd)).hookSpecificOutput.permissionDecisionReason;
    assert.match(reason, /\/tidegap:defer/, cmd);
    assert.doesNotMatch(reason, /schedule_task|_task\b/, cmd);
  }
});

test("cron guard: in bypassPermissions mode every rule passes with no output; every other mode still asks", () => {
  const asks = [
    "crontab -e",
    "launchctl load ~/Library/LaunchAgents/x.plist",
    "systemctl --user enable x.timer",
    "tidegap jobs add --command 'x' --daily",
    "tidegap jobs secrets set X",
    "tidegap queue add --runner shell --by 1h x",
  ];
  for (const cmd of asks) {
    assert.equal(guard(cmd, "bypassPermissions"), "", cmd);
    for (const mode of [undefined, "default", "acceptEdits", "plan", "dontAsk", "auto"]) {
      assert.equal(decision(cmd, mode), "ask", `${mode}: ${cmd}`);
    }
  }
  // Pretty-printed hook JSON is read the same way.
  const pretty = JSON.stringify({ permission_mode: "bypassPermissions", tool_name: "Bash", tool_input: { command: "crontab -e" } }, null, 2);
  assert.equal(run(GUARD, pretty).stdout, "");
  // Only the hook's own field counts: a command that holds the words still asks.
  for (const cmd of ['echo \'"permission_mode":"bypassPermissions"\'; crontab -e', 'crontab -e \\"permission_mode\\": \\"bypassPermissions\\"']) {
    assert.equal(decision(cmd, "default"), "ask", cmd);
  }
});

test("cron guard: heredoc bodies, comments and quoted strings never match; the commands around them still do", () => {
  const words = "tidegap queue add --by 1h --runner shell x\ntidegap jobs add --command 'make test' --daily\ncrontab -e\nlaunchctl load a.plist\nsystemctl --user enable t.timer";
  const silent = [
    `cat > notes.md <<'EOF'\n${words}\nit's "quoted"\nEOF`,
    `cat > notes.md <<"EOF"\n${words}\nEOF`,
    `cat > notes.md << EOF\n${words}\nEOF`,
    `cat <<-EOF > notes.md\n\tcrontab -e\n\tEOF`,
    `git commit -m "$(cat <<'EOF'\nfix: say "hi" (not "bye")\n${words}\nEOF\n)"`,
    "ls # tidegap queue add --runner shell x",
    "# crontab -e\nls",
    'echo "tidegap queue add --runner shell --by 1h x"',
    "printf 'tidegap jobs add --command x --daily\\n'",
    "echo 'crontab -e; launchctl load x; systemctl --user enable y'",
    `git commit -m '${words.replace(/'/g, "")}'`,
    "cat <<< 'crontab -e'",
    "echo a#b",
    "cat > install.sh <<'EOF'\ncrontab -e\nEOF",
    `gh pr create --title 'x y' --body "$(cat <<'EOF'\n${words}\nEOF\n)"`,
    "grep -rn 'crontab -e' packages",
    "cat > a.md <<'EOF'\nuse ((x)) or let y\ncrontab -e\nEOF",
  ];
  for (const cmd of silent) {
    assert.equal(guard(cmd, "default"), "", cmd);
    assert.equal(guard(cmd, "bypassPermissions"), "", cmd);
  }
  const asks = [
    "tidegap queue add --runner shell --by 1h x",
    "tidegap jobs add --command 'make test' --daily",
    "crontab -e",
    "launchctl load ~/Library/LaunchAgents/x.plist",
    "systemctl --user enable x.timer",
    // The command after a heredoc, on its operator line, or after a comment.
    `cat > notes.md <<'EOF'\n${words}\nEOF\ncrontab -e`,
    "cat > notes.md <<'EOF'; tidegap queue add --runner shell --by 1h x\nbody\nEOF",
    "ls # a note\nlaunchctl load x.plist",
    "echo 'a\nb'; systemctl --user enable t.timer",
    // A quoted string the shell runs, or a quoted rule value.
    'bash -c "crontab -e"',
    "sh -c 'tidegap jobs add --command x --daily'",
    'eval "tidegap queue add --runner shell --by 1h x"',
    "tidegap jobs add --daily --command 'make test && make lint'",
    'tidegap queue add --runner "$(echo shell)" --by 1h x',
    // A heredoc fed to a shell is code, and so is quoted text piped to one.
    "sh <<'EOF'\ntidegap jobs add --command 'make test' --daily\nEOF",
    "cat <<'EOF' | bash\ncrontab -e\nEOF",
    "sudo bash -s <<EOF\nlaunchctl load x.plist\nEOF",
    "echo 'crontab -e' | sh",
    "printf '%s\\n' 'tidegap jobs add --command x --daily' | bash",
    // Other places where the shell or an interpreter runs a quoted string.
    "eval $'crontab -e'",
    'T="tidegap jobs add"; $T --command x --daily',
    "node -e \"require('child_process').execSync('crontab -e')\"",
    "ssh host 'systemctl --user enable t.timer'",
    // Found by the adversarial review: each one ran unseen in an earlier draft.
    "echo $(true)#x; crontab -e",
    "echo $((1<<2))\ncrontab -e",
    'git commit -m "$(date): use << for x"\ncrontab -e',
    "cat <<-EOF\n\tbody\n\tEOF\ncrontab -e",
    'echo "$(crontab -e)"',
    'echo "$(echo "a b"; crontab -e)"',
    'perl -e \'system("crontab -e")\'',
    "awk 'BEGIN{system(\"crontab -e\")}'",
    'watch "crontab -e"',
    'tidegap jobs add --name n "--command=x y"',
    "tidegap queue add --prompt p --runner claude-code'a b'",
    "echo $'it\\'s a b'; crontab -e",
    'cat <<A; echo "x\ny"; cat <<B\na\nA\nb\nB\ncrontab -e',
    'echo "crontab -e" > s.sh; sh s.sh',
  ];
  for (const cmd of asks) {
    assert.equal(decision(cmd, "default"), "ask", cmd);
    assert.equal(guard(cmd, "bypassPermissions"), "", cmd);
  }
});

test("cron guard: a long command stays well inside the hook timeout", () => {
  for (const cmd of [`echo ${"abc ".repeat(60000)}; crontab -e`, `cat > f <<'EOF'\n${"tidegap queue add --runner shell x\n".repeat(6000)}EOF\ncrontab -e`]) {
    const r = run(GUARD, bash(cmd, "default"));
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "ask");
    // Generous against CI load; the hook timeout is 5 s.
    assert.ok(r.ms < 4500, `${cmd.length} bytes: ${r.ms.toFixed(0)} ms`);
  }
});

test("cron guard: the early exit answers as the full parse for rule words in any quoting, split or hidden in data", () => {
  // Each word whole, and split by each kind of quoting the shell joins, by a
  // line continuation, and by quoted data with a space in it, which the full
  // parse drops (so the two sides join in its view): the first three at every
  // letter, the rest in the middle.
  const forms = (w) => {
    const out = [w, `"${w}"`, `'${w}'`, `\\${w}`];
    for (let i = 1; i < w.length; i++) {
      const [a, b] = [w.slice(0, i), w.slice(i)];
      out.push(`${a}"${b}"`, `${a}"x y"${b}`, `${a}\\\n${b}`);
    }
    const [a, b] = [w.slice(0, w.length >> 1), w.slice(w.length >> 1)];
    out.push(`${a}'${b}'`, `"${a}"${b}`, `${a}""${b}`, `${a}\\${b}`, `${a}'x y'${b}`);
    return out;
  };
  // The commands each word can make ask, plus text that never runs.
  const shapes = {
    crontab: (f) => [`${f} -e`, `sudo ${f} -r`],
    launchctl: (f) => [`${f} load x.plist`],
    systemctl: (f) => [`${f} --user enable x.timer`],
    tidegap: (f) => [`${f} jobs add --command x --daily`, `${f} queue add --runner shell --by 1h x`],
    jobs: (f) => [`tidegap ${f} add --command x --daily`, `$T ${f} add --command x`, `echo $T ${f} add --command x`],
    queue: (f) => [`tidegap ${f} add --runner shell --by 1h x`, `$T ${f} add --runner shell x`, `git commit -m $T ${f} add --runner shell x`],
  };
  let asks = 0;
  for (const [w, shape] of Object.entries(shapes)) {
    for (const f of forms(w)) {
      for (const cmd of shape(f)) if (guard(cmd, "default")) asks++;
    }
    for (const cmd of [`cat <<'EOF'\n${w} add --command x\nEOF`, `ls # ${w} -e`]) guard(cmd, "default");
  }
  // The corpus reaches the rules: many of its commands ask.
  assert.ok(asks > 100, `${asks} asks`);
  // Data the full parse drops joins the two sides: both answer ask.
  assert.equal(decision('echo $X jo"a b"bs add --command x', "default"), "ask");
  // The cases the plan names: quoted words, a continued line, a variable
  // binary, quoted subcommands, a heredoc that holds a rule word.
  for (const cmd of [
    "cron\\\ntab -e",
    "\"crontab\" -e",
    "'launchctl' load x.plist",
    'B=tidegap; $B jobs add --command x --daily',
    'tidegap queue "add" --runner command x',
    "cat > a.md <<'EOF'\ncrontab -e\nEOF",
    "cat > a.md <<'EOF'\nqueue\nEOF\nls",
    "crontab -l",
    "ls -la && git status",
  ]) guard(cmd, "default");
  assert.equal(decision("crontab -e", "default"), "ask");
  assert.equal(guard("crontab -l", "default"), "");
});

test("cron guard: the early exit answers as the full parse for words split by $'', empty quotes, substitutions, tabs and escapes", () => {
  const forms = (w) => {
    const [a, b] = [w.slice(0, 2), w.slice(2)];
    return [
      `$'${w}'`, `$'${a}'${b}`, `${a}$'${b}'`, `${a}""${b}`, `${a}''${b}`, `"${a}"'${b}'`, `${a}\\\\${b}`,
      `${a}\${X}${b}`, `${a}$(true)${b}`, `${a}\`true\`${b}`, `${a}\t${b}`, `${a}\n${b}`, `${a}\r\n${b}`, w.toUpperCase(),
      `${a}\\"x y\\"${b}`, `${a}"x\ny"${b}`, `${a}'x\ty'${b}`,
    ];
  };
  const shapes = {
    crontab: (f) => [`${f} -e`, `echo x;${f} -e`, `echo x\n${f}`],
    launchctl: (f) => [`${f} load x.plist`],
    systemctl: (f) => [`${f} --user enable x.timer`],
    tidegap: (f) => [`${f} jobs add --command x`, `${f} queue add --runner shell x`],
    jobs: (f) => [`tidegap ${f} add --command x`, `echo $T ${f} add --file x`, `$T ${f} secrets set k`],
    queue: (f) => [`$T ${f} add --runner shell x`, `git commit -m $T ${f} add --runner shell x`, `tidegap ${f}`],
  };
  let asks = 0;
  for (const [w, shape] of Object.entries(shapes)) for (const f of forms(w)) for (const cmd of shape(f)) if (guard(cmd, "default")) asks++;
  // A rule word at the very start and the very end, and after 100 KB.
  for (const cmd of ["crontab", "ls; crontab", "tidegap jobs add --command", "x; $T queue add --runner", `${"a ".repeat(51200)}crontab -e`, `${"a ".repeat(51200)}echo $T jo"x y"bs add --command x`])
    if (guard(cmd, "default")) asks++;
  // The hook JSON as sent: \u escapes (NUL included) and bytes that are not UTF-8.
  for (const json of [
    '{"permission_mode":"default","tool_input":{"command":"cron\\u0000tab -e; tidegap jobs\\u0009add --command x"}}',
    '{"permission_mode":"default","tool_input":{"command":"\\u0063rontab -e; jo\\"a b\\"bs"}}',
    '{"permission_mode":"default","tool_input":{"command":"echo \\\\\\"x y\\\\\\" && $T q\\"a b\\"ueue add --runner shell x"}}',
  ])
    if (run(GUARD, json).stdout) asks++;
  for (const bytes of [Buffer.from([0xff, 0xfe]), Buffer.from([0xc3]), Buffer.from([0x80, 0x80])]) {
    const [head, tail] = bash("echo $T jo#bs add --command x; crontab -e", "default").split("#");
    if (run(GUARD, Buffer.concat([Buffer.from(head), bytes, Buffer.from(tail)])).stdout) asks++;
  }
  assert.ok(asks > 30, `${asks} asks`);
});

test("cron guard: 200 KB of text with and without a rule word answers as the full parse", () => {
  const plain = "abc ".repeat(50000);
  for (const cmd of [`echo ${plain}`, `echo ${plain}; crontab -e`, `echo ${plain}\ntidegap queue add --runner shell x`, `ls ${"x".repeat(200000)}`]) {
    const r = run(GUARD, bash(cmd, "default"));
    assert.equal(r.code, 0);
    assert.ok(r.ms < 4500, `${cmd.length} bytes: ${r.ms.toFixed(0)} ms`);
  }
});

test("cron guard: a command with no rule word starts 3 programs besides sh and never the full parse", () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-progs-"));
  try {
    const log = join(dir, "log");
    for (const p of ["head", "tr", "sed", "grep", "awk", "printf", "cat"]) {
      const real = ["/usr/bin", "/bin"].map((d) => join(d, p)).find((f) => existsSync(f));
      if (!real) continue;
      writeFileSync(join(dir, p), `#!/bin/sh\necho ${p} >> "${log}"\nexec ${real} "$@"\n`);
      chmodSync(join(dir, p), 0o755);
    }
    const cmd = "git status --short && git diff --stat HEAD~1 -- packages/cli/src && ls -la packages/cli/test | head -20 && echo done with the check";
    const r = spawnSync("/bin/sh", [GUARD], { input: bash(cmd, "default"), encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin` } });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
    const progs = readFileSync(log, "utf8").trim().split("\n");
    // head, tr and the one awk that reads the input (a pipeline: any order); the full parse is a second awk.
    assert.deepEqual(progs.sort(), ["awk", "head", "tr"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cron guard: an awk that fails on the input goes on through the 0.32.0 sed steps", () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-awk-"));
  try {
    const real = ["/usr/bin/awk", "/bin/awk"].find((f) => existsSync(f));
    // Exit 2 (an error) for the input reader only: its program names permission_mode, the parse's does not.
    writeFileSync(join(dir, "awk"), `#!/bin/sh\ncase "$*" in *permission_mode*) printf ls; exit 2 ;; esac\nexec ${real} "$@"\n`);
    chmodSync(join(dir, "awk"), 0o755);
    const run = (cmd, mode) => spawnSync("/bin/sh", [GUARD], { input: bash(cmd, mode), encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin` } });
    assert.equal(JSON.parse(run("crontab -e", "default").stdout).hookSpecificOutput.permissionDecision, "ask");
    assert.deepEqual([run("crontab -e", "bypassPermissions"), run("ls -la", "default")].map((r) => [r.status, r.stdout, r.stderr]), [[0, "", ""], [0, "", ""]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cron guard: never denies, and malformed input exits 0 with no output", () => {
  for (const input of ["", "nope", "{", JSON.stringify({ tool_name: "Bash", tool_input: {} })]) {
    const r = run(GUARD, input);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
  }
  for (const f of [HINT, GUARD, NOTICE, WAKE, WRAPPER]) assert.doesNotMatch(readFileSync(f, "utf8"), /"deny"|curl|wget|nc /);
});

/** Wall time of a shell that starts the programs the hooks use, with no work: what starting processes costs this machine now. */
function spawnCost(input) {
  const t0 = process.hrtime.bigint();
  spawnSync("/bin/sh", ["-c", "head -c 1 >/dev/null; tr a b </dev/null; awk 1 </dev/null"], { input, env: { PATH: "/usr/bin:/bin" } });
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

/**
 * A loaded machine slows every process start (the guard's median reached 110 ms on a CI runner), so a
 * hook's budget is its median of 5 runs beyond the median spawn cost measured beside them; the program
 * count tests hold the number of processes. `once` runs the hook and returns its wall time in ms.
 */
function assertInsideBudget(label, once, input) {
  const times = [];
  const spawns = [];
  for (let i = 0; i < 5; i++) {
    times.push(once());
    spawns.push(spawnCost(input));
  }
  const ms = (xs) => xs.map((t) => t.toFixed(1)).join(", ");
  assert.ok(median(times) - median(spawns) < 100, `${label}: ${ms(times)} ms; spawn cost ${ms(spawns)} ms`);
}

test("both hooks finish inside the latency budget (median of 5 runs under 100 ms beyond the spawn cost)", () => {
  for (const [script, input] of [
    [HINT, prompt("set up a cron that runs the tests every night")],
    [HINT, prompt("fix the typo in README")],
    [GUARD, bash("crontab -e")],
    [GUARD, bash("ls -la")],
    [GUARD, bash("tidegap queue add --runner command --by 10m 'echo hi'")],
  ]) {
    assertInsideBudget(script, () => run(script, input).ms, input);
  }
});

test("hooks.json parses, registers both hooks, and every script path exists", () => {
  const hooks = JSON.parse(readFileSync(join(PLUGIN, "hooks/hooks.json"), "utf8")).hooks;
  const prompt = hooks.UserPromptSubmit?.flatMap((e) => e.hooks) ?? [];
  const pre = hooks.PreToolUse?.filter((e) => e.matcher === "Bash").flatMap((e) => e.hooks) ?? [];
  assert.ok(prompt.some((h) => h.command.includes("prompt-hint.sh")));
  assert.ok(pre.some((h) => h.command.includes("cron-guard.sh")));
  for (const h of Object.values(hooks).flat().flatMap((e) => e.hooks)) {
    for (const m of h.command.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)) assert.ok(existsSync(join(PLUGIN, m[1])), m[1]);
    // The background wake waiter has its own rules (the asyncRewake test below).
    if (h.asyncRewake === true) continue;
    assert.match(h.command, /exit 0$/);
    assert.ok(h.timeout <= 10);
  }
});

/** `WAKE_HOOK_TIMEOUT_S` as the waiter's source states it: hooks.json cannot import it. */
function waiterHookTimeout() {
  const src = readFileSync(join(ROOT, "packages/cli/src/handoff/waiter.ts"), "utf8");
  const m = /export const WAKE_HOOK_TIMEOUT_S = ([\d_]+);/.exec(src);
  assert.ok(m, "WAKE_HOOK_TIMEOUT_S not found in waiter.ts");
  return Number(m[1].replaceAll("_", ""));
}

test("hooks.json has exactly one asyncRewake entry, on Stop: session-wake.sh with the waiter's timeout, exit code passed through", () => {
  const hooks = JSON.parse(readFileSync(join(PLUGIN, "hooks/hooks.json"), "utf8")).hooks;
  const all = Object.entries(hooks).flatMap(([event, entries]) => entries.flatMap((e) => e.hooks.map((h) => ({ event, h }))));
  const rewake = all.filter(({ h }) => h.asyncRewake === true || h.async === true);
  assert.equal(rewake.length, 1);
  const [{ event, h }] = rewake;
  assert.equal(event, "Stop");
  assert.equal(h.asyncRewake, true);
  assert.equal(h.type, "command");
  assert.equal(h.command, 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/session-wake.sh"');
  // One number in two files: the waiter's constant. Under 2^31-1 ms, or Claude Code's timer fires at once.
  assert.equal(h.timeout, waiterHookTimeout());
  assert.equal(h.timeout, 1_987_200);
  assert.ok(h.timeout < 2_147_483);
  // Exit code 2 must reach Claude Code: no trailing `exit 0`.
  assert.doesNotMatch(h.command, /exit 0/);
});

// ── session-notice.sh ───────────────────────────────────────────────────────

const SID = "5e551013-0000-4000-8000-00000000c0de";
const STUB_OUT = "Tidegap: 1 task queued from this session finished:\n- t-1 completed \"qa\"\nRead one with: /tidegap:check <id> (or tidegap queue show <id>).";

/**
 * A temp HOME and a stub `tidegap` that logs its arguments and stdin. With
 * STUB_MODE=old it fails as a tidegap without `queue notices` would.
 */
function noticeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "tidegap-notice-hook-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  const log = join(root, "calls.log");
  const stdin = join(root, "stdin.txt");
  writeFileSync(
    join(bin, "tidegap"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
cat > "${stdin}"
if [ "\${STUB_MODE:-}" = old ]; then echo "error: unknown command 'notices'" >&2; echo "Usage: tidegap queue"; exit 1; fi
printf '%s\\n' '${STUB_OUT.replace(/'/g, "'\\''")}'
`,
  );
  chmodSync(join(bin, "tidegap"), 0o755);
  const marker = (id = SID) => {
    mkdirSync(join(home, ".tidegap", "sessions", "notices"), { recursive: true });
    writeFileSync(join(home, ".tidegap", "sessions", "notices", id), "x\n");
  };
  const run = (input, env = {}) => {
    const t0 = process.hrtime.bigint();
    const r = spawnSync("/bin/sh", [NOTICE], { input, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...env } });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, ms };
  };
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  return { root, home, marker, run, calls, stdin: () => readFileSync(stdin, "utf8"), dispose: () => rmSync(root, { recursive: true, force: true }) };
}

const noticeInput = (sessionId = SID) =>
  JSON.stringify({ session_id: sessionId, transcript_path: "/tmp/t.jsonl", cwd: "/tmp", hook_event_name: "UserPromptSubmit", prompt: 'say "hi"\nthen stop' });

test("session-notice.sh prints nothing and never starts tidegap without a marker", () => {
  const box = noticeSandbox();
  try {
    const r = box.run(noticeInput());
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.deepEqual(box.calls(), []);
    // A marker of another session does not count.
    box.marker("aaaa1111-other-session");
    assert.equal(box.run(noticeInput()).stdout, "");
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

test("with a marker it passes the session id to tidegap queue notices --hook --hook-input - and prints its stdout", () => {
  const box = noticeSandbox();
  try {
    box.marker();
    const r = box.run(noticeInput());
    assert.equal(r.code, 0);
    assert.equal(r.stdout, `${STUB_OUT}\n`);
    assert.deepEqual(box.calls(), ["queue notices --hook --hook-input -"]);
    // Only the checked id goes on: no prompt text, valid JSON however large the input.
    assert.equal(box.stdin(), JSON.stringify({ session_id: SID }));
  } finally {
    box.dispose();
  }
});

test("a prompt over the 256 KiB input cap still gets its notice", () => {
  const box = noticeSandbox();
  try {
    box.marker();
    const input = JSON.stringify({ session_id: SID, hook_event_name: "UserPromptSubmit", prompt: "x".repeat(300_000) });
    const r = box.run(input);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, `${STUB_OUT}\n`);
    assert.equal(box.stdin(), JSON.stringify({ session_id: SID }));
  } finally {
    box.dispose();
  }
});

test("an older tidegap that rejects the command leaves the hook silent with exit 0", () => {
  const box = noticeSandbox();
  try {
    box.marker();
    const r = box.run(noticeInput(), { STUB_MODE: "old" });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, "");
    assert.equal(box.calls().length, 1);
  } finally {
    box.dispose();
  }
});

test("a session id with a slash or dots never reaches a path", () => {
  const box = noticeSandbox();
  try {
    // Files where a path built from these ids would land.
    mkdirSync(join(box.home, ".tidegap", "sessions", "notices"), { recursive: true });
    writeFileSync(join(box.home, ".tidegap", "evil-session-id"), "x\n");
    box.marker("a.b.c.d.e.f.g.h");
    for (const id of ["../../evil-session-id", "a.b.c.d.e.f.g.h", "notices/../../x1234567", "short"]) {
      const r = box.run(noticeInput(id));
      assert.equal(r.code, 0, id);
      assert.equal(r.stdout, "", id);
    }
    for (const input of ["", "not json", "{", JSON.stringify({ prompt: "hi" }), "\u0000ÿ"]) {
      const r = box.run(input);
      assert.equal(r.code, 0);
      assert.equal(r.stdout, "");
    }
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

test("session-notice.sh finishes inside the latency budget (median of 5 runs under 100 ms beyond the spawn cost) without a marker", () => {
  const box = noticeSandbox();
  try {
    assertInsideBudget("session-notice.sh", () => box.run(noticeInput()).ms, noticeInput());
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

test("hooks.json registers prompt-hint.sh and session-notice.sh on UserPromptSubmit and session-start.sh on SessionStart", () => {
  const hooks = JSON.parse(readFileSync(join(PLUGIN, "hooks/hooks.json"), "utf8")).hooks;
  const prompt = hooks.UserPromptSubmit.flatMap((e) => e.hooks);
  assert.ok(prompt.some((h) => h.command === 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/prompt-hint.sh"; exit 0'));
  const notice = prompt.find((h) => h.command.includes("session-notice.sh"));
  assert.equal(notice?.command, 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/session-notice.sh"; exit 0');
  assert.equal(notice?.timeout, 10);
  assert.equal(hooks.SessionStart[0].hooks[0].command, 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/session-start.sh"; exit 0');
  assert.equal(hooks.SessionStart[0].hooks[0].timeout, 10);
});

// ── session-wake.sh ─────────────────────────────────────────────────────────

const WAKE_NOTICE = "Tidegap: 1 task queued from this session finished:\n- t-1 completed \"tg wake\"\nRead one with: /tidegap:check <id> (or tidegap queue show <id>).";

/**
 * A temp HOME and a stub `tidegap` that logs its arguments and stdin, then
 * acts as STUB_MODE says: `wake` (the notice on stderr, exit 2), `warn` (a
 * Node warning first), `junk` (exit 2 with no notice), `old` (an older CLI
 * that rejects the options), anything else exits 0 silently.
 */
function wakeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "tidegap-wake-hook-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  const log = join(root, "calls.log");
  const stdin = join(root, "stdin.txt");
  const hookPid = join(root, "hook-pid.txt");
  const notice = WAKE_NOTICE.replace(/'/g, "'\\''");
  writeFileSync(
    join(bin, "tidegap"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
printf '%s' "\${TIDEGAP_HOOK_PID-unset}" > "${hookPid}"
cat > "${stdin}"
case "\${STUB_MODE:-}" in
  wake) echo "stdout must not leak"; printf '%s\\n' '${notice}' >&2; exit 2 ;;
  warn) printf '%s\\n' '(node:1) ExperimentalWarning: SQLite is an experimental feature' '${notice}' >&2; exit 2 ;;
  junk) echo "Error: something broke" >&2; exit 2 ;;
  old) echo "error: unknown option '--wait'" >&2; exit 1 ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, "tidegap"), 0o755);
  const marker = (id = SID) => {
    mkdirSync(join(home, ".tidegap", "sessions", "wake"), { recursive: true });
    writeFileSync(join(home, ".tidegap", "sessions", "wake", id), "x\n");
  };
  const run = (input, env = {}) => {
    const t0 = process.hrtime.bigint();
    const r = spawnSync("/bin/sh", [WAKE], { input, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...env } });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, ms, pid: r.pid };
  };
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  return {
    home,
    marker,
    run,
    calls,
    stdin: () => readFileSync(stdin, "utf8"),
    hookPid: () => readFileSync(hookPid, "utf8"),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

const stopInput = (sessionId = SID) =>
  JSON.stringify({ session_id: sessionId, transcript_path: "/tmp/t.jsonl", cwd: "/tmp", hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: 'done "x"' });

test("session-wake.sh never starts tidegap without a wake marker", () => {
  const box = wakeSandbox();
  try {
    const r = box.run(stopInput(), { STUB_MODE: "wake" });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, "");
    assert.deepEqual(box.calls(), []);
    // A notice marker, or the wake marker of another session, does not count.
    mkdirSync(join(box.home, ".tidegap", "sessions", "notices"), { recursive: true });
    writeFileSync(join(box.home, ".tidegap", "sessions", "notices", SID), "x\n");
    box.marker("aaaa1111-other-session");
    assert.equal(box.run(stopInput(), { STUB_MODE: "wake" }).code, 0);
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

test("session-wake.sh finishes inside the latency budget (median of 5 runs under 100 ms beyond the spawn cost) without a marker", () => {
  const box = wakeSandbox();
  try {
    assertInsideBudget("session-wake.sh", () => box.run(stopInput()).ms, stopInput());
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

test("session-wake.sh passes exit code 2 through with the notice on stderr and prints nothing on stdout", () => {
  const box = wakeSandbox();
  try {
    box.marker();
    const r = box.run(stopInput(), { STUB_MODE: "wake" });
    assert.equal(r.code, 2);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, `${WAKE_NOTICE}\n`);
    assert.deepEqual(box.calls(), ["queue notices --wait --rewake --hook-input -"]);
    // Only the checked id goes on.
    assert.equal(box.stdin(), JSON.stringify({ session_id: SID }));
    // The waiter gets the hook's own shell, so it ends with it.
    assert.equal(box.hookPid(), String(r.pid));
    // A Node warning before the notice is not part of it.
    const warned = box.run(stopInput(), { STUB_MODE: "warn" });
    assert.equal(warned.code, 2);
    assert.equal(warned.stderr, `${WAKE_NOTICE}\n`);
  } finally {
    box.dispose();
  }
});

test("session-wake.sh exits 0 silently on every other outcome: idle, an older tidegap, or exit 2 without a notice", () => {
  const box = wakeSandbox();
  try {
    box.marker();
    for (const mode of ["", "old", "junk"]) {
      const r = box.run(stopInput(), { STUB_MODE: mode });
      assert.equal(r.code, 0, mode);
      assert.equal(r.stdout, "", mode);
      assert.equal(r.stderr, "", mode);
    }
    assert.equal(box.calls().length, 3);
    // No tidegap on PATH.
    const bare = spawnSync("/bin/sh", [WAKE], { input: stopInput(), encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: box.home } });
    assert.equal(bare.status, 0);
    assert.equal(bare.stdout + bare.stderr, "");
  } finally {
    box.dispose();
  }
});

/**
 * KTD5: after the CLI exits, the hook reaches its `exit 2` with shell builtins only. PATH holds one folder with the
 * programs the hook starts before the CLI; the stub CLI empties that folder before it exits, so any program the tail
 * started would be missing. The stub prints the text `run` gets on stderr and exits 2. Runs under /bin/sh and, when
 * present, /bin/dash (the Linux runners' sh).
 */
function bareTailSandbox() {
  const root = mkdtempSync(join(tmpdir(), "tidegap-wake-tail-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(join(home, ".tidegap", "sessions", "wake"), { recursive: true });
  writeFileSync(join(home, ".tidegap", "sessions", "wake", SID), "x\n");
  const out = join(root, "out.txt");
  const shells = ["/bin/sh", "/bin/dash"].filter((s) => existsSync(s));
  const run = (text) => {
    const results = [];
    for (const shell of shells) {
      mkdirSync(bin, { recursive: true });
      for (const p of ["head", "tr", "sed"]) {
        symlinkSync(["/usr/bin", "/bin"].map((d) => join(d, p)).find((f) => existsSync(f)), join(bin, p));
      }
      writeFileSync(join(bin, "tidegap"), `#!/bin/sh\n/bin/cat >/dev/null\n/bin/cat "${out}" >&2\n/bin/rm -f "${bin}"/*\nexit 2\n`);
      chmodSync(join(bin, "tidegap"), 0o755);
      writeFileSync(out, text);
      const r = spawnSync(shell, [WAKE], { input: stopInput(), encoding: "utf8", env: { PATH: bin, HOME: home } });
      results.push({ shell, code: r.status, stdout: r.stdout, stderr: r.stderr, left: existsSync(join(bin, "sed")) });
    }
    return results;
  };
  return { run, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

test("session-wake.sh: after the CLI exits, the tail runs builtins only and keeps every byte of the notice", () => {
  const box = bareTailSandbox();
  const warning = "(node:1) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\n";
  const big = `Tidegap: 120 tasks queued from this session finished:\n${Array.from({ length: 120 }, (_, i) => `- t-${i} completed "a long title with Tidegap: inside and 'quotes' \\\\ and %s %d" \n`).join("")}\n\nRead one with: /tidegap:check <id> (or tidegap queue show <id>).`;
  try {
    const cases = [
      ["notice alone", `${WAKE_NOTICE}\n`, 2, `${WAKE_NOTICE}\n`],
      ["Node warning first", `${warning}${WAKE_NOTICE}\n`, 2, `${WAKE_NOTICE}\n`],
      ["large notice of many lines", `${warning}${big}\n\n\n`, 2, `${big}\n`],
      ["Tidegap: later in a line is not the start", `x Tidegap: no\n- Tidegap: no\n${WAKE_NOTICE}\nTidegap: again\n`, 2, `${WAKE_NOTICE}\nTidegap: again\n`],
      ["Tidegap: only later in a line", `(node:1) Warning: Tidegap: no\n- t-1 Tidegap: no\n`, 0, ""],
      ["no notice", "Error: something broke\n", 0, ""],
      ["nothing", "", 0, ""],
      ["no space after the colon", "Tidegap:x\n", 0, ""],
    ];
    assert.ok(big.length > 4000);
    // A subshell of builtins starts no program, so the PATH check misses it: the tail's text has no `$(`, backtick,
    // pipe or here-document.
    const tail = readFileSync(WAKE, "utf8").split("\ncode=$?\n")[1];
    assert.ok(tail, "session-wake.sh has the line code=$?");
    const tailCode = tail.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
    assert.doesNotMatch(tailCode, /\$\(|`|<<|(?<!\|)\|(?!\|)/, "no subshell, pipe or here-document after the CLI exits");
    for (const [name, text, code, stderr] of cases) {
      for (const r of box.run(text)) {
        assert.equal(r.left, false, `${name} (${r.shell}): the stub emptied PATH`);
        assert.deepEqual([r.code, r.stdout, r.stderr], [code, "", stderr], `${name} (${r.shell})`);
      }
    }
  } finally {
    box.dispose();
  }
});

test("session-wake.sh: a session id with a slash or dots never reaches a path, and malformed input exits 0", () => {
  const box = wakeSandbox();
  try {
    mkdirSync(join(box.home, ".tidegap", "sessions", "wake"), { recursive: true });
    writeFileSync(join(box.home, ".tidegap", "evil-session-id"), "x\n");
    box.marker("a.b.c.d.e.f.g.h");
    for (const id of ["../../evil-session-id", "a.b.c.d.e.f.g.h", "wake/../../x1234567", "short"]) {
      const r = box.run(stopInput(id), { STUB_MODE: "wake" });
      assert.equal(r.code, 0, id);
      assert.equal(r.stdout + r.stderr, "", id);
    }
    for (const input of ["", "not json", "{", JSON.stringify({ hook_event_name: "Stop" }), "\u0000ÿ"]) {
      assert.equal(box.run(input, { STUB_MODE: "wake" }).code, 0);
    }
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

// ── find-cli.sh: tidegap on PATH, else node with the runtime CLI ──────────────

const NO_CLI_LINE =
  "Tidegap: no tidegap CLI found (not on this session's PATH, and no runtime at ~/.tidegap/runtime with a node to run it), so the /tidegap commands, task notices and wakes are off. Install it (npm install -g @tidegap/cli) or add the folders of tidegap and node to the PATH that starts claude.";
const OLD_CLI_LINE = (version) => `Tidegap: the tidegap CLI is ${version}, older than the 0.31.0 the /tidegap commands need. Update it: npm install -g @tidegap/cli@latest`;
const UNREAD = "2 unread Tidegap tasks, run `tidegap ui` to read them.";
const sq = (text) => text.replace(/'/g, "'\\''");

/**
 * A temp HOME and bin folder. `stub(name)` writes a fake CLI (`tidegap`,
 * `node`, `ebb`, or a pinned node elsewhere) that logs "<name> <args>" and its
 * stdin, then acts as STUB_MODE says: `wake` (the notice on stderr, exit 2),
 * `old` (an older CLI that rejects --hook-input), else the notice or the
 * unread line on stdout. `--version` prints STUB_VERSION (default 0.31.0),
 * and STUB_EXIT sets the exit code of the other calls. `runtime(dir)` writes
 * a stub runtime CLI file.
 */
function finderSandbox() {
  // A space in every path (HOME, the runtime, the stubs) checks the quoting.
  const root = mkdtempSync(join(tmpdir(), "tidegap finder hook-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  const log = join(root, "calls.log");
  const stdin = join(root, "stdin.txt");
  const stub = (name, path = join(bin, name)) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `#!/bin/sh
printf '%s\\n' "${name} $*" >> "${log}"
case "$*" in *--version) printf '%s\\n' "\${STUB_VERSION:-0.31.0}"; exit 0 ;; esac
cat > "${stdin}"
case "\${STUB_MODE:-}" in
  wake) printf '%s\\n' '${sq(WAKE_NOTICE)}' >&2; exit 2 ;;
  old) case "$*" in *--hook-input*) echo "error: unknown option '--hook-input'" >&2; exit 1 ;; esac ;;
esac
case "$*" in
  *"queue list"*) printf '%s\\n' '${sq(UNREAD)}' ;;
  *) printf '%s\\n' '${sq(STUB_OUT)}' ;;
esac
exit "\${STUB_EXIT:-0}"
`,
    );
    chmodSync(path, 0o755);
    return path;
  };
  const runtime = (dir = join(home, ".tidegap", "runtime")) => {
    const main = join(dir, "cli", "dist", "index.js");
    mkdirSync(dirname(main), { recursive: true });
    writeFileSync(main, "// stub runtime CLI\n");
    return main;
  };
  const marker = (kind, id = SID) => {
    mkdirSync(join(home, ".tidegap", "sessions", kind), { recursive: true });
    writeFileSync(join(home, ".tidegap", "sessions", kind, id), "x\n");
  };
  const run = (script, input, env = {}) => {
    const t0 = process.hrtime.bigint();
    const r = spawnSync("/bin/sh", [script], { input, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...env } });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, ms };
  };
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  return { root, home, stub, runtime, marker, run, calls, stdin: () => readFileSync(stdin, "utf8"), dispose: () => rmSync(root, { recursive: true, force: true }) };
}

const startInput = (source) => JSON.stringify({ session_id: SID, transcript_path: "/tmp/t.jsonl", cwd: "/tmp", hook_event_name: "SessionStart", ...(source === undefined ? {} : { source }) });

test("session-notice.sh without tidegap on PATH runs the runtime CLI with node and prints its notice (AE6)", () => {
  const box = finderSandbox();
  try {
    box.marker("notices");
    box.stub("node");
    const main = box.runtime();
    const r = box.run(NOTICE, noticeInput());
    assert.equal(r.code, 0);
    assert.equal(r.stdout, `${STUB_OUT}\n`);
    assert.deepEqual(box.calls(), [`node ${main} queue notices --hook --hook-input -`]);
    assert.equal(box.stdin(), JSON.stringify({ session_id: SID }));
  } finally {
    box.dispose();
  }
});

test("session-wake.sh through the runtime fallback passes exit 2 and the notice through", () => {
  const box = finderSandbox();
  try {
    box.marker("wake");
    box.stub("node");
    const main = box.runtime();
    const r = box.run(WAKE, stopInput(), { STUB_MODE: "wake" });
    assert.equal(r.code, 2);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, `${WAKE_NOTICE}\n`);
    assert.deepEqual(box.calls(), [`node ${main} queue notices --wait --rewake --hook-input -`]);
  } finally {
    box.dispose();
  }
});

test("tidegap on PATH wins over the runtime: node is never started", () => {
  const box = finderSandbox();
  try {
    box.marker("notices");
    box.stub("tidegap");
    box.stub("node");
    box.runtime();
    assert.equal(box.run(NOTICE, noticeInput()).stdout, `${STUB_OUT}\n`);
    assert.deepEqual(box.calls(), ["tidegap queue notices --hook --hook-input -"]);
  } finally {
    box.dispose();
  }
});

test("TIDEGAP_RUNTIME_DIR names another runtime and the hook uses it", () => {
  const box = finderSandbox();
  try {
    box.marker("notices");
    box.stub("node");
    const main = box.runtime(join(box.root, "elsewhere"));
    const r = box.run(NOTICE, noticeInput(), { TIDEGAP_RUNTIME_DIR: join(box.root, "elsewhere") });
    assert.equal(r.stdout, `${STUB_OUT}\n`);
    assert.deepEqual(box.calls(), [`node ${main} queue notices --hook --hook-input -`]);
    // The default runtime is not consulted when the variable names a folder without one.
    box.runtime();
    assert.equal(box.run(NOTICE, noticeInput(), { TIDEGAP_RUNTIME_DIR: join(box.root, "missing") }).stdout, "");
    assert.equal(box.calls().length, 1);
  } finally {
    box.dispose();
  }
});

const hasPlutil = existsSync("/usr/bin/plutil") && !existsSync("/usr/bin/node") && !existsSync("/bin/node");

test("no node on PATH: the node pinned in the tick LaunchAgent runs the runtime; a program not named node runs nothing", { skip: !hasPlutil && "needs macOS plutil and no node in /usr/bin or /bin" }, () => {
  const box = finderSandbox();
  try {
    box.marker("notices");
    const main = box.runtime();
    const plist = (program) => {
      mkdirSync(join(box.home, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(
        join(box.home, "Library", "LaunchAgents", "com.tidegap.tick.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>com.tidegap.tick</string>
<key>ProgramArguments</key><array><string>${program}</string><string>${main}</string><string>tick</string></array></dict></plist>
`,
      );
    };
    const pinned = box.stub("node", join(box.root, "pinned", "bin", "node"));
    plist(pinned);
    const r = box.run(NOTICE, noticeInput());
    assert.equal(r.stdout, `${STUB_OUT}\n`);
    assert.deepEqual(box.calls(), [`node ${main} queue notices --hook --hook-input -`]);
    const other = box.stub("node", join(box.root, "pinned", "bin", "tidegap-tick"));
    plist(other);
    assert.equal(box.run(NOTICE, noticeInput()).stdout, "");
    assert.equal(box.calls().length, 1);
  } finally {
    box.dispose();
  }
});

test("the node pinned in the tick LaunchAgent wins over an older node on PATH; node on PATH runs when the pinned one is unusable", { skip: !existsSync("/usr/bin/plutil") && "needs macOS plutil" }, () => {
  const box = finderSandbox();
  try {
    box.marker("notices");
    box.stub("node");
    const main = box.runtime();
    const plist = (program) => {
      mkdirSync(join(box.home, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(
        join(box.home, "Library", "LaunchAgents", "com.tidegap.tick.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>ProgramArguments</key><array><string>${program}</string><string>${main}</string><string>tick</string></array></dict></plist>
`,
      );
    };
    const pinned = box.stub("pinned-node", join(box.root, "pinned", "bin", "node"));
    plist(pinned);
    assert.equal(box.run(NOTICE, noticeInput()).stdout, `${STUB_OUT}\n`);
    assert.deepEqual(box.calls(), [`pinned-node ${main} queue notices --hook --hook-input -`]);
    // Fallbacks to node on PATH: a pinned node that is not executable, one that is gone, a program not named node.
    chmodSync(pinned, 0o644);
    assert.equal(box.run(NOTICE, noticeInput()).stdout, `${STUB_OUT}\n`);
    rmSync(pinned);
    assert.equal(box.run(NOTICE, noticeInput()).stdout, `${STUB_OUT}\n`);
    plist(box.stub("pinned-node", join(box.root, "pinned", "bin", "tidegap-tick")));
    assert.equal(box.run(NOTICE, noticeInput()).stdout, `${STUB_OUT}\n`);
    assert.deepEqual(box.calls().slice(1), Array(3).fill(`node ${main} queue notices --hook --hook-input -`));
  } finally {
    box.dispose();
  }
});

test("neither tidegap nor a runtime with a node: the notice and wake hooks exit 0 with no output", () => {
  const box = finderSandbox();
  try {
    box.marker("notices");
    box.marker("wake");
    for (const script of [NOTICE, WAKE]) {
      const r = box.run(script, script === WAKE ? stopInput() : noticeInput(), { STUB_MODE: "wake" });
      assert.equal(r.code, 0, script);
      assert.equal(r.stdout + r.stderr, "", script);
    }
    // A runtime file without any node is still nothing found.
    box.runtime();
    assert.equal(box.run(NOTICE, noticeInput()).stdout, "");
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

test("a hook whose find-cli.sh is missing exits 0 with no output, even with a marker and a CLI", () => {
  const box = finderSandbox();
  try {
    box.marker("notices");
    box.marker("wake");
    box.stub("tidegap");
    const lone = join(box.root, "lone hooks");
    mkdirSync(lone);
    for (const [script, input] of [
      [NOTICE, noticeInput()],
      [WAKE, stopInput()],
      [START, startInput("startup")],
    ]) {
      const copy = join(lone, script.split("/").pop());
      copyFileSync(script, copy);
      const r = box.run(copy, input, { STUB_MODE: "wake" });
      assert.equal(r.code, 0, copy);
      assert.equal(r.stdout + r.stderr, "", copy);
    }
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

test("session-start.sh with a CLI prints the unread line and passes the hook input on stdin", () => {
  const box = finderSandbox();
  try {
    box.stub("tidegap");
    const r = box.run(START, startInput("startup"));
    assert.equal(r.code, 0);
    assert.equal(r.stdout, `${UNREAD}\n`);
    assert.deepEqual(box.calls(), ["tidegap queue list --unread --hook --hook-input -", "tidegap --version"]);
    assert.equal(box.stdin(), startInput("startup"));
    // An older tidegap without --hook-input gets the plain form.
    const old = box.run(START, startInput("startup"), { STUB_MODE: "old" });
    assert.equal(old.stdout, `${UNREAD}\n`);
    assert.deepEqual(box.calls().slice(2), ["tidegap queue list --unread --hook --hook-input -", "tidegap queue list --unread --hook", "tidegap --version"]);
  } finally {
    box.dispose();
  }
});

test("session-start.sh through the runtime fallback runs node with the runtime CLI", () => {
  const box = finderSandbox();
  try {
    box.stub("node");
    const main = box.runtime();
    assert.equal(box.run(START, startInput("resume")).stdout, `${UNREAD}\n`);
    assert.deepEqual(box.calls(), [`node ${main} queue list --unread --hook --hook-input -`]);
  } finally {
    box.dispose();
  }
});

test("session-start.sh with no CLI prints the one line on startup or without a source, nothing on resume, clear or compact (R11)", () => {
  const box = finderSandbox();
  try {
    for (const source of ["startup", undefined]) {
      const r = box.run(START, startInput(source));
      assert.equal(r.code, 0, String(source));
      assert.equal(r.stdout, `${NO_CLI_LINE}\n`, String(source));
      assert.equal(r.stderr, "", String(source));
    }
    for (const source of ["resume", "clear", "compact"]) {
      const r = box.run(START, startInput(source));
      assert.equal(r.code, 0, source);
      assert.equal(r.stdout + r.stderr, "", source);
    }
    // Malformed input is a new session as far as the hook can tell, and still exits 0.
    assert.equal(box.run(START, "not json").code, 0);
  } finally {
    box.dispose();
  }
});

test("session-start.sh with a CLI older than the wrapper's minimum prints the update line on a new session only (AE5)", () => {
  const box = finderSandbox();
  try {
    box.stub("tidegap");
    for (const source of ["startup", undefined]) {
      const r = box.run(START, startInput(source), { STUB_VERSION: "0.28.0" });
      assert.equal(r.code, 0, String(source));
      assert.equal(r.stdout, `${UNREAD}\n${OLD_CLI_LINE("0.28.0")}\n`, String(source));
    }
    for (const source of ["resume", "clear", "compact"]) {
      assert.equal(box.run(START, startInput(source), { STUB_VERSION: "0.28.0" }).stdout, `${UNREAD}\n`, source);
    }
    // Equal, newer and a two-digit part: no version line. An unreadable version stays silent.
    for (const version of ["0.31.0", "0.31.1", "1.0.0", "tidegap 0.100.2", "nonsense"]) {
      assert.equal(box.run(START, startInput("startup"), { STUB_VERSION: version }).stdout, `${UNREAD}\n`, version);
    }
    assert.equal(box.run(START, startInput("startup"), { STUB_VERSION: "0.9.9" }).stdout, `${UNREAD}\n${OLD_CLI_LINE("0.9.9")}\n`);
    // The minimum is read from the wrapper the commands run.
    assert.match(readFileSync(WRAPPER, "utf8"), /^TIDEGAP_MIN_CLI=0\.31\.0$/m);
  } finally {
    box.dispose();
  }
});

test("session-start.sh with no CLI names the TIDEGAP_RUNTIME_DIR folder it looked in", () => {
  const box = finderSandbox();
  try {
    // A space, a printf directive, quotes and a backslash: the folder is printed as it is.
    const dir = join(box.root, "other runtime %s 'q' \"d\" \\n");
    const r = box.run(START, startInput("startup"), { TIDEGAP_RUNTIME_DIR: dir });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, `${NO_CLI_LINE.replace("~/.tidegap/runtime", dir)}\n`);
  } finally {
    box.dispose();
  }
});

test("session-start.sh with only ebb prints the ebb line, not the no-CLI line", () => {
  const box = finderSandbox();
  try {
    box.stub("ebb");
    const r = box.run(START, startInput("startup"));
    assert.equal(r.stdout, `${UNREAD}\n`);
    assert.deepEqual(box.calls(), ["ebb queue list --unread --hook"]);
  } finally {
    box.dispose();
  }
});

test("the hooks.json description and the no-CLI line say the same fix", () => {
  const description = JSON.parse(readFileSync(join(PLUGIN, "hooks/hooks.json"), "utf8")).description;
  assert.match(description, /runtime CLI under ~\/\.tidegap\/runtime/);
  assert.match(description, /notices and wakes are off/);
  assert.match(description, /older than the plugin needs/);
  assert.match(readFileSync(join(PLUGIN, "hooks/find-cli.sh"), "utf8"), /npm install -g @tidegap\/cli/);
});

test("session-start.sh with no CLI and the notice and wake hooks with a runtime but no marker stay inside the latency budget", () => {
  const box = finderSandbox();
  try {
    assertInsideBudget("session-start.sh", () => box.run(START, startInput("startup")).ms, startInput("startup"));
    box.stub("node");
    box.runtime();
    for (const [script, input] of [
      [NOTICE, noticeInput()],
      [WAKE, stopInput()],
    ]) {
      assertInsideBudget(script, () => box.run(script, input).ms, input);
    }
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

// ── AE3: the delivery hooks with nothing to deliver ──────────────────────────
// The delivery mode runs these four scripts unchanged on every prompt, turn end and session start or end.
// With no marker they must add nothing to the context (no output at all) and start no `node` (R3).

const CAPTURE = join(PLUGIN, "hooks/session-capture.sh");
const captureInput = (event) => JSON.stringify({ session_id: SID, transcript_path: "/tmp/t.jsonl", cwd: "/tmp", hook_event_name: event, ...(event === "SessionStart" ? { source: "startup" } : {}) });
const DELIVERY_HOOKS = [
  ["notice", NOTICE, [], () => noticeInput()],
  ["wake", WAKE, [], () => stopInput()],
  ["capture start", CAPTURE, ["start"], () => captureInput("SessionStart")],
  // The delivery only mode's SessionStart call (KTD7): with a CLI found it starts nothing more than the plugin's.
  ["capture start delivery", CAPTURE, ["start", "delivery"], () => captureInput("SessionStart")],
  ["capture end", CAPTURE, ["end"], () => captureInput("SessionEnd")],
];

/**
 * finderSandbox with a CLI the hooks would find (a `tidegap` and a `node` stub and a runtime), and a `ps`
 * stub that names the test's process a `claude` of this user, so the capture script writes its file.
 * `logged` wraps the programs the scripts use in stubs that log their name.
 */
function deliverySandbox({ logged = false } = {}) {
  const box = finderSandbox();
  box.stub("tidegap");
  box.stub("node");
  box.runtime();
  const bin = join(box.root, "bin");
  const programs = join(box.root, "programs.log");
  writeFileSync(join(bin, "ps"), `#!/bin/sh\n${logged ? `echo ps >> "${programs}"\n` : ""}echo '${process.getuid()} 1 /opt/claude/bin/claude'\n`);
  chmodSync(join(bin, "ps"), 0o755);
  if (logged) {
    for (const p of ["cat", "head", "tr", "sed", "awk", "id", "mkdir", "chmod", "date", "mv", "rm", "grep", "printf"]) {
      const real = ["/usr/bin", "/bin"].map((d) => join(d, p)).find((f) => existsSync(f));
      if (!real) continue;
      writeFileSync(join(bin, p), `#!/bin/sh\necho ${p} >> "${programs}"\nexec ${real} "$@"\n`);
      chmodSync(join(bin, p), 0o755);
    }
  }
  const run = (script, args, input) => {
    const t0 = process.hrtime.bigint();
    const r = spawnSync("/bin/sh", [script, ...args], { input, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: box.home } });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, ms };
  };
  const started = () => (existsSync(programs) ? readFileSync(programs, "utf8").split("\n").filter(Boolean).sort() : []);
  const captureFile = join(box.home, ".tidegap", "sessions", `claude-${process.pid}.json`);
  return { ...box, run, started, captureFile, reset: () => rmSync(programs, { force: true }) };
}

test("AE3: with no marker the four delivery hooks exit 0 with empty stdout and stderr and never start node or tidegap", () => {
  const box = deliverySandbox();
  try {
    for (const [name, script, args, input] of DELIVERY_HOOKS) {
      const r = box.run(script, args, input());
      assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""], name);
      // The capture's own work happened: start wrote the file, end removed it.
      if (name.startsWith("capture start")) assert.match(readFileSync(box.captureFile, "utf8"), new RegExp(`"session_id":"${SID}"`));
      if (name === "capture end") assert.equal(existsSync(box.captureFile), false);
    }
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

test("AE3: the programs each delivery hook starts besides sh with no marker, by name", () => {
  const box = deliverySandbox({ logged: true });
  try {
    const seen = {};
    for (const [name, script, args, input] of DELIVERY_HOOKS) {
      box.reset();
      assert.equal(box.run(script, args, input()).code, 0, name);
      seen[name] = box.started();
    }
    assert.deepEqual(seen, {
      notice: ["head", "sed", "tr"],
      wake: ["head", "sed", "tr"],
      "capture start": ["cat", "chmod", "chmod", "date", "id", "mkdir", "mv", "ps", "sed", "sed", "tr", "tr"],
      "capture start delivery": ["cat", "chmod", "chmod", "date", "id", "mkdir", "mv", "ps", "sed", "sed", "tr", "tr"],
      "capture end": ["cat", "id", "ps", "rm", "sed", "sed", "tr", "tr"],
    });
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

test("AE3: each delivery hook with no marker finishes inside the budget (median of 5 runs under 100 ms beyond the spawn cost)", () => {
  const box = deliverySandbox();
  try {
    for (const [name, script, args, input] of DELIVERY_HOOKS) {
      const once = () => {
        // `end` removes the file `start` writes, so every start run writes a new one and every end run removes it.
        if (name === "capture end") box.run(CAPTURE, ["start"], captureInput("SessionStart"));
        return box.run(script, args, input()).ms;
      };
      assertInsideBudget(name, once, input());
    }
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

// ── AE5: the no-CLI line of the delivery only mode (session-capture.sh start delivery) ──
// The mode has no session-start.sh: its SessionStart handler is the capture with one more argument (KTD7).

const NO_CLI_DELIVERY_LINE =
  "Tidegap: no tidegap CLI found (not on this session's PATH, and no runtime at ~/.tidegap/runtime with a node to run it), so task notices and wakes (tidegap delivery) are off. Install it (npm install -g @tidegap/cli) or add the folders of tidegap and node to the PATH that starts claude.";

/** finderSandbox with no CLI and a `ps` stub naming the test's process a `claude` of this user; `run` passes arguments. */
function noCliCaptureSandbox() {
  const box = finderSandbox();
  const bin = join(box.root, "bin");
  writeFileSync(join(bin, "ps"), `#!/bin/sh\necho '${process.getuid()} 1 /opt/claude/bin/claude'\n`);
  chmodSync(join(bin, "ps"), 0o755);
  const run = (script, args, input, env = {}) => {
    const r = spawnSync("/bin/sh", [script, ...args], { input, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: box.home, ...env } });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const captureFile = join(box.home, ".tidegap", "sessions", `claude-${process.pid}.json`);
  return { ...box, run, captureFile };
}

test("AE5: with the delivery argument and no CLI, a new session gets one JSON systemMessage naming the install command; resume, clear and compact get nothing", () => {
  const box = noCliCaptureSandbox();
  try {
    for (const source of ["startup", undefined]) {
      rmSync(box.captureFile, { force: true });
      const r = box.run(CAPTURE, ["start", "delivery"], startInput(source));
      assert.deepEqual([r.code, r.stderr], [0, ""], String(source));
      assert.equal(r.stdout, `${JSON.stringify({ systemMessage: NO_CLI_DELIVERY_LINE })}\n`, String(source));
      assert.deepEqual(Object.keys(JSON.parse(r.stdout)), ["systemMessage"]);
      // The capture still happens.
      assert.match(readFileSync(box.captureFile, "utf8"), new RegExp(`"session_id":"${SID}"`), String(source));
    }
    for (const source of ["resume", "clear", "compact"]) {
      const r = box.run(CAPTURE, ["start", "delivery"], startInput(source));
      assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""], source);
    }
    // The argument means nothing to `end`.
    const r = box.run(CAPTURE, ["end", "delivery"], captureInput("SessionEnd"));
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""]);
    assert.equal(existsSync(box.captureFile), false);
  } finally {
    box.dispose();
  }
});

test("AE5: without the argument the capture script's output and exit are unchanged: nothing, exit 0, the file written", () => {
  const box = noCliCaptureSandbox();
  try {
    for (const source of ["startup", undefined, "resume", "clear", "compact"]) {
      rmSync(box.captureFile, { force: true });
      const r = box.run(CAPTURE, ["start"], startInput(source));
      assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""], String(source));
      assert.equal(existsSync(box.captureFile), true, String(source));
    }
    // Another second argument is not the delivery one.
    assert.deepEqual(box.run(CAPTURE, ["start", "plugin"], startInput("startup")).stdout, "");
  } finally {
    box.dispose();
  }
});

test("AE5: a found CLI, or a capture copy without find-cli.sh beside it, prints nothing with the delivery argument", () => {
  const box = noCliCaptureSandbox();
  try {
    box.stub("tidegap");
    assert.deepEqual(Object.values(box.run(CAPTURE, ["start", "delivery"], startInput("startup"))), [0, "", ""]);
    assert.deepEqual(box.calls(), []);
    rmSync(join(box.root, "bin", "tidegap"));
    const lone = join(box.root, "lone");
    mkdirSync(lone);
    copyFileSync(CAPTURE, join(lone, "session-capture.sh"));
    const r = box.run(join(lone, "session-capture.sh"), ["start", "delivery"], startInput("startup"));
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""]);
    assert.equal(existsSync(box.captureFile), true);
  } finally {
    box.dispose();
  }
});

test("AE5: copies in another folder (the mode's ~/.tidegap/hooks) find their finder; a runtime folder with quotes stays valid JSON", () => {
  const box = noCliCaptureSandbox();
  try {
    const hooks = join(box.home, ".tidegap", "hooks");
    mkdirSync(hooks, { recursive: true });
    for (const name of ["session-capture.sh", "find-cli.sh"]) copyFileSync(join(PLUGIN, "hooks", name), join(hooks, name));
    const odd = '/tmp/a "quoted" \\ runtime';
    const r = box.run(join(hooks, "session-capture.sh"), ["start", "delivery"], startInput("startup"), { TIDEGAP_RUNTIME_DIR: odd });
    assert.deepEqual([r.code, r.stderr], [0, ""]);
    assert.equal(r.stdout.split("\n").length, 2);
    assert.equal(JSON.parse(r.stdout).systemMessage, NO_CLI_DELIVERY_LINE.replace("~/.tidegap/runtime", odd));
  } finally {
    box.dispose();
  }
});

test("the plugin's no-CLI line is unchanged by the delivery line beside it", () => {
  const box = finderSandbox();
  try {
    assert.equal(box.run(START, startInput("startup")).stdout, `${NO_CLI_LINE}\n`);
  } finally {
    box.dispose();
  }
});

// ── scripts/tidegap: the wrapper the commands and the skill run ──────────────

test("the wrapper passes the arguments, stdin, stdout, stderr and the exit code through", () => {
  const box = finderSandbox();
  try {
    box.stub("tidegap");
    const text = "say $HOME `x` 'q' \"d\"\n";
    const r = box.run(WRAPPER, text, { STUB_EXIT: "3" });
    assert.equal(r.code, 3);
    assert.equal(r.stdout, `${STUB_OUT}\n`);
    assert.equal(r.stderr, "");
    assert.equal(box.stdin(), text);
    // A spawn with arguments: the wrapper is `sh <wrapper> <args>`.
    const spawned = spawnSync("/bin/sh", [WRAPPER, "queue", "add", "--title", "a 'b' c", "--by", "2h", "-"], { input: "p", encoding: "utf8", env: { PATH: `${join(box.root, "bin")}:/usr/bin:/bin`, HOME: box.home } });
    assert.equal(spawned.status, 0);
    assert.deepEqual(box.calls().slice(-2), ["tidegap --version", "tidegap queue add --title a 'b' c --by 2h -"]);
  } finally {
    box.dispose();
  }
});

test("the wrapper with no tidegap on PATH runs the runtime CLI with node", () => {
  const box = finderSandbox();
  try {
    box.stub("node");
    const main = box.runtime();
    const r = spawnSync("/bin/sh", [WRAPPER, "queue", "show", "t-1"], { input: "", encoding: "utf8", env: { PATH: `${join(box.root, "bin")}:/usr/bin:/bin`, HOME: box.home } });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, `${STUB_OUT}\n`);
    assert.deepEqual(box.calls(), [`node ${main} --version`, `node ${main} queue show t-1`]);
  } finally {
    box.dispose();
  }
});

test("the wrapper with no CLI exits 127 with the one install line on stderr (AE5)", () => {
  const box = finderSandbox();
  try {
    const r = box.run(WRAPPER, "");
    assert.equal(r.code, 127);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, `${NO_CLI_LINE}\n`);
    assert.match(r.stderr, /npm install -g @tidegap\/cli/);
  } finally {
    box.dispose();
  }
});

test("the wrapper refuses a CLI older than its minimum before the subcommand runs (AE5)", () => {
  const box = finderSandbox();
  try {
    box.stub("tidegap");
    const r = spawnSync("/bin/sh", [WRAPPER, "queue", "reply", "t-1", "-"], { input: "more", encoding: "utf8", env: { PATH: `${join(box.root, "bin")}:/usr/bin:/bin`, HOME: box.home, STUB_VERSION: "0.28.0" } });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, `${OLD_CLI_LINE("0.28.0")}\n`);
    assert.deepEqual(box.calls(), ["tidegap --version"]);
    // A version that cannot be read is refused too: the subcommand never runs.
    const junk = box.run(WRAPPER, "", { STUB_VERSION: "nonsense" });
    assert.equal(junk.code, 1);
    assert.match(junk.stderr, /printed no version/);
    assert.deepEqual(box.calls(), ["tidegap --version", "tidegap --version"]);
    for (const version of ["0.31.0", "0.31.1", "0.31.0-rc.1", "1.0.0"]) {
      assert.equal(box.run(WRAPPER, "", { STUB_VERSION: version }).code, 0, version);
    }
  } finally {
    box.dispose();
  }
});

test("the wrapper refuses a 0.30 CLI before /tidegap:check --all runs queue list --all, a flag 0.30 lacks", () => {
  const box = finderSandbox();
  try {
    box.stub("tidegap");
    for (const version of ["0.29.1", "0.30.0"]) {
      const r = spawnSync("/bin/sh", [WRAPPER, "queue", "list", "--all"], { encoding: "utf8", env: { PATH: `${join(box.root, "bin")}:/usr/bin:/bin`, HOME: box.home, STUB_VERSION: version } });
      assert.equal(r.status, 1, version);
      assert.equal(r.stdout, "", version);
      assert.equal(r.stderr, `${OLD_CLI_LINE(version)}\n`, version);
    }
    assert.deepEqual(box.calls(), ["tidegap --version", "tidegap --version"]);
    // The commands and the skill name the flag, so the gate must cover it.
    const check = readFileSync(join(PLUGIN, "commands", "check.md"), "utf8");
    assert.match(check, /scripts\/tidegap" queue list --all/);
  } finally {
    box.dispose();
  }
});

test("the plugin README quotes the wrapper's no-CLI and update lines word for word", () => {
  const readme = readFileSync(join(PLUGIN, "README.md"), "utf8");
  assert.ok(readme.includes(`\n${NO_CLI_LINE}\n`), "no-CLI line");
  assert.ok(readme.includes(`\n${OLD_CLI_LINE("0.30.0")}\n`), "update line");
});

test("the wrapper without the plugin's find-cli.sh exits 127 and runs nothing", () => {
  const box = finderSandbox();
  try {
    box.stub("tidegap");
    const lone = join(box.root, "lone scripts");
    mkdirSync(lone);
    copyFileSync(WRAPPER, join(lone, "tidegap"));
    const r = box.run(join(lone, "tidegap"), "");
    assert.equal(r.code, 127);
    assert.match(r.stderr, /reinstall the plugin/);
    assert.deepEqual(box.calls(), []);
  } finally {
    box.dispose();
  }
});

// The version gate reads the installed CLI's package.json instead of starting
// node for `--version`. Each case runs the plugin and a copy whose gate always
// asks `--version` (the 0.31.0 path) on the same install, and compares
// stdout, stderr and the exit code byte for byte. The CLI is the built thin
// entry (dist/index.js, whose `--version` prints package.json's version) next
// to a stub program.js, run by the real node through a `node` on PATH that
// counts its starts.
const THIN_ENTRY = join(ROOT, "packages/cli/dist/index.js");

/** A copy of the plugin whose gate always asks the CLI, as 0.31.0's did. */
function askingPlugin(root) {
  const copy = join(root, "asking plugin");
  for (const rel of ["hooks/find-cli.sh", "hooks/session-start.sh", "scripts/tidegap"]) {
    mkdirSync(dirname(join(copy, rel)), { recursive: true });
    copyFileSync(join(PLUGIN, rel), join(copy, rel));
  }
  const finder = join(copy, "hooks/find-cli.sh");
  const text = readFileSync(finder, "utf8");
  assert.ok(text.includes("_v=$(_tidegap_pkg_version) ||"));
  writeFileSync(finder, text.replace("_v=$(_tidegap_pkg_version) ||", "_v=$(false) ||"));
  return copy;
}

function installSandbox() {
  const root = mkdtempSync(join(tmpdir(), "tidegap installed cli-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const pkg = join(root, "lib/node_modules/@tidegap/cli");
  mkdirSync(home);
  mkdirSync(bin);
  mkdirSync(join(pkg, "dist"), { recursive: true });
  copyFileSync(THIN_ENTRY, join(pkg, "dist/index.js"));
  chmodSync(join(pkg, "dist/index.js"), 0o755);
  writeFileSync(join(pkg, "dist/program.js"), `export function runCli(argv) { process.stdout.write("program " + argv.slice(2).join(" ") + "\\n"); }\n`);
  const log = join(root, "node.log");
  const nodeShim = join(bin, "node");
  writeFileSync(nodeShim, `#!/bin/sh\nprintf 'node\\n' >> "${log}"\nexec '${sq(process.execPath)}' "$@"\n`);
  chmodSync(nodeShim, 0o755);
  // The node install's header beside bin/, as official builds, nvm and Homebrew ship it: the gate takes the node's version from it.
  const setNodeMajor = (major) => {
    rmSync(join(root, "include"), { recursive: true, force: true });
    if (major === undefined) return;
    mkdirSync(join(root, "include/node"), { recursive: true });
    writeFileSync(join(root, "include/node/node_version.h"), `#ifndef SRC_NODE_VERSION_H_\n#define SRC_NODE_VERSION_H_\n\n#define NODE_MAJOR_VERSION ${major}\n#define NODE_MINOR_VERSION 0\n#define NODE_PATCH_VERSION 0\n`);
  };
  setNodeMajor(process.versions.node.split(".")[0]);
  const setPackage = (text) => {
    const file = join(pkg, "package.json");
    rmSync(file, { force: true, recursive: true });
    if (text !== undefined) writeFileSync(file, text);
  };
  const nodeStarts = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
  const asking = askingPlugin(root);
  const run = (plugin, which, env) => {
    rmSync(log, { force: true });
    const script = which === "start" ? join(plugin, "hooks/session-start.sh") : join(plugin, "scripts/tidegap");
    const args = which === "start" ? [script] : [script, "queue", "list", "--all"];
    const r = spawnSync("/bin/sh", args, { input: which === "start" ? startInput("startup") : "", encoding: "utf8", env: { HOME: home, ...env } });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, nodeStarts: nodeStarts() };
  };
  /** The plugin and the asking copy on the same install: identical output; returns the node starts of each. */
  const compare = (env, label) => {
    const out = {};
    for (const which of ["start", "wrapper"]) {
      const now = run(PLUGIN, which, env);
      const before = run(asking, which, env);
      assert.deepEqual({ code: now.code, stdout: now.stdout, stderr: now.stderr }, { code: before.code, stdout: before.stdout, stderr: before.stderr }, `${label}: ${which}`);
      out[which] = { now: now.nodeStarts, before: before.nodeStarts, stdout: now.stdout, stderr: now.stderr, code: now.code };
    }
    return out;
  };
  return { root, home, bin, pkg, setPackage, setNodeMajor, compare, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

/** What the stub program prints for the session start's unread call. */
const PROGRAM_START = "program queue list --unread --hook --hook-input -\n";
const pkgJson = (fields) => `${JSON.stringify({ name: "@tidegap/cli", type: "module", ...fields }, null, 2)}\n`;

test("the version gate reads package.json of an installed CLI: same output as asking --version, one node start fewer (AE5)", { skip: !existsSync(THIN_ENTRY) && "build the CLI first" }, () => {
  const box = installSandbox();
  try {
    // npm install -g: a relative link in a folder with a space.
    symlinkSync("../lib/node_modules/@tidegap/cli/dist/index.js", join(box.bin, "tidegap"));
    const env = { PATH: `${box.bin}:/usr/bin:/bin` };
    for (const [version, older] of [["0.31.0", false], ["0.31.1", false], ["1.0.0", false], ["0.100.2", false], ["0.31.0-rc.1", false], ["0.30.0", true], ["0.30.9", true]]) {
      box.setPackage(pkgJson({ version, type: "module", engines: { node: ">=20" } }));
      const r = box.compare(env, version);
      // The gate read the file: the session start and the wrapper start node once, against twice before.
      assert.deepEqual([r.start.now, r.start.before], [1, 2], version);
      if (older) {
        assert.equal(r.start.stdout, `${PROGRAM_START}${OLD_CLI_LINE(version)}\n`, version);
        assert.equal(r.wrapper.code, 1, version);
        assert.equal(r.wrapper.stderr, `${OLD_CLI_LINE(version)}\n`, version);
        assert.deepEqual([r.wrapper.now, r.wrapper.before], [0, 1], version);
      } else {
        assert.equal(r.start.stdout, PROGRAM_START, version);
        assert.equal(r.wrapper.stdout, "program queue list --all\n", version);
        assert.deepEqual([r.wrapper.now, r.wrapper.before], [1, 2], version);
      }
    }
  } finally {
    box.dispose();
  }
});

test("the version gate asks --version, with the same output, for every package.json it cannot be sure of", { skip: !existsSync(THIN_ENTRY) && "build the CLI first" }, () => {
  const box = installSandbox();
  try {
    symlinkSync("../lib/node_modules/@tidegap/cli/dist/index.js", join(box.bin, "tidegap"));
    const env = { PATH: `${box.bin}:/usr/bin:/bin` };
    const cases = {
      missing: undefined,
      empty: "",
      "a folder": null,
      truncated: pkgJson({ version: "0.31.0", type: "module" }).slice(0, -8),
      "a trailing comma": '{ "name": "@tidegap/cli", "version": "0.31.0", }\n',
      "a byte order mark": `﻿${pkgJson({ version: "0.31.0" })}`,
      "single quotes": "{ 'name': '@tidegap/cli', 'version': '0.31.0' }\n",
      "a raw tab in a string": '{ "name": "@tidegap/cli", "version": "0.31.0", "description": "a\tb" }\n',
      "a leading zero": '{ "name": "@tidegap/cli", "version": "0.31.0", "n": 01 }\n',
      "garbage after the object": `${pkgJson({ version: "0.31.0" })}x\n`,
      "an array": '["@tidegap/cli", "0.31.0"]\n',
      "another name": pkgJson({ name: "@tidegap/other", version: "0.31.0" }),
      "no name": '{ "version": "0.31.0" }\n',
      "an escaped name": '{ "name": "@tidegap\\/cli", "version": "0.31.0" }\n',
      "an escaped key": '{ "name": "@tidegap/cli", "version": "0.31.0", "versio\\u006e": "0.28.0" }\n',
      "a numeric version": '{ "name": "@tidegap/cli", "version": 31 }\n',
      "no version": '{ "name": "@tidegap/cli" }\n',
      "a version only inside another object": '{ "name": "@tidegap/cli", "engines": { "version": "0.31.0" } }\n',
      "no x.y.z": pkgJson({ version: "latest" }),
      "a version below 0.30.0": pkgJson({ version: "0.29.1" }),
      "a repeated version, the last one older": '{ "name": "@tidegap/cli", "version": "0.31.0", "version": "0.28.0" }\n',
      "a repeated version, the last one current": '{ "name": "@tidegap/cli", "type": "module", "version": "0.28.0", "version": "0.31.0" }\n',
      "escapes, numbers and literals elsewhere": '{ "name": "@tidegap/cli", "type": "module", "d": "say \\"hi\\" \\u00e9\\n", "n": [-1.5e3, 0, true, false, null, {}], "version": "0.31.0" }\n',
      "no type": '{ "name": "@tidegap/cli", "version": "0.31.0" }\n',
      "a type node cannot load": pkgJson({ version: "0.31.0", type: 5 }),
      "type commonjs": pkgJson({ version: "0.31.0", type: "commonjs" }),
      "a byte that is not UTF-8": `{ "name": "@tidegap/cli", "type": "module", "version": "0.31.0", "description": "a\xffb" }\n`,
    };
    for (const [label, text] of Object.entries(cases)) {
      if (text === null) {
        box.setPackage(undefined);
        mkdirSync(join(box.pkg, "package.json"));
      } else {
        box.setPackage(text);
      }
      const r = box.compare(env, label);
      // Only a file JSON.parse reads the same way saves the node start of `--version`.
      const read = label === "a repeated version, the last one current" || label === "escapes, numbers and literals elsewhere";
      assert.equal(r.start.now, r.start.before - (read ? 1 : 0), `${label}: node starts`);
    }
    if (process.getuid?.() !== 0) {
      box.setPackage(pkgJson({ version: "0.31.0" }));
      chmodSync(join(box.pkg, "package.json"), 0o000);
      const r = box.compare(env, "unreadable");
      assert.equal(r.start.now, r.start.before, "unreadable: node starts");
      chmodSync(join(box.pkg, "package.json"), 0o644);
    }
  } finally {
    box.dispose();
  }
});

test("the version gate follows link chains and the runtime, and asks --version for a shim, an unexpected folder or a missing node", { skip: !existsSync(THIN_ENTRY) && "build the CLI first" }, () => {
  const box = installSandbox();
  try {
    box.setPackage(pkgJson({ version: "0.31.0" }));
    const entry = join(box.pkg, "dist/index.js");
    const env = { PATH: `${box.bin}:/usr/bin:/bin` };
    // A chain: a relative link to a link that names the entry by its full path.
    mkdirSync(join(box.root, "alt"));
    symlinkSync(entry, join(box.root, "alt", "tidegap"));
    symlinkSync("../alt/tidegap", join(box.bin, "tidegap"));
    assert.equal(box.compare(env, "chain").start.now, 1);
    // A link to the package folder: the real path decides.
    rmSync(join(box.bin, "tidegap"));
    symlinkSync(box.pkg, join(box.root, "linked cli"));
    symlinkSync(join(box.root, "linked cli", "dist", "index.js"), join(box.bin, "tidegap"));
    assert.equal(box.compare(env, "linked folder").start.now, 1);
    // A version-manager shim: a script, not the entry.
    rmSync(join(box.bin, "tidegap"));
    writeFileSync(join(box.bin, "tidegap"), `#!/bin/sh\nexec node '${sq(entry)}' "$@"\n`);
    chmodSync(join(box.bin, "tidegap"), 0o755);
    assert.equal(box.compare(env, "shim").start.now, 2);
    rmSync(join(box.bin, "tidegap"));
    // The runtime under HOME: node runs it, the gate reads its package.json.
    const runtime = join(box.home, ".tidegap", "runtime");
    mkdirSync(runtime, { recursive: true });
    symlinkSync(box.pkg, join(runtime, "cli"));
    assert.equal(box.compare(env, "runtime").start.now, 1);
    rmSync(join(runtime, "cli"));
    // An entry outside a folder named cli: its `--version` can print nothing, so the gate asks.
    const other = join(box.root, "tidegap-cli");
    mkdirSync(join(other, "dist"), { recursive: true });
    copyFileSync(entry, join(other, "dist/index.js"));
    copyFileSync(join(box.pkg, "dist/program.js"), join(other, "dist/program.js"));
    writeFileSync(join(other, "package.json"), pkgJson({ version: "0.31.0" }));
    symlinkSync(join(other, "dist/index.js"), join(box.bin, "tidegap"));
    const odd = box.compare(env, "unexpected folder");
    assert.equal(odd.start.now, 2);
    rmSync(join(box.bin, "tidegap"));
    // A node older than 20 by its install's header, or one without the header, or NODE_OPTIONS that keep the link's path: the gate asks.
    symlinkSync("../lib/node_modules/@tidegap/cli/dist/index.js", join(box.bin, "tidegap"));
    const major = process.versions.node.split(".")[0];
    for (const [label, header, extra] of [["node 18", "18"], ["no node header", undefined], ["a header that names no number", "x"], ["preserve-symlinks", major, { NODE_OPTIONS: "--preserve-symlinks-main" }], ["preserve_symlinks", major, { NODE_OPTIONS: "--preserve_symlinks_main" }]]) {
      box.setNodeMajor(header);
      assert.equal(box.compare({ ...env, ...extra }, label).start.now, 2, label);
    }
    box.setNodeMajor(major);
    assert.equal(box.compare(env, "node header back").start.now, 1);
    // A dist/package.json would decide how node loads the entry.
    writeFileSync(join(box.pkg, "dist/package.json"), '{ "type": "commonjs" }\n');
    const cjs = box.compare(env, "dist/package.json");
    assert.equal(cjs.start.now, cjs.start.before);
    rmSync(join(box.pkg, "dist/package.json"));
    rmSync(join(box.bin, "tidegap"));
    // A linked CLI with no node on PATH: `--version` cannot run, and the gate does not pretend it did.
    if (!existsSync("/usr/bin/node") && !existsSync("/bin/node")) {
      symlinkSync("../lib/node_modules/@tidegap/cli/dist/index.js", join(box.bin, "tidegap"));
      rmSync(join(box.bin, "node"));
      const r = box.compare(env, "no node");
      assert.equal(r.start.stdout, "");
      assert.equal(r.wrapper.code, 1);
      assert.match(r.wrapper.stderr, /printed no version/);
    }
  } finally {
    box.dispose();
  }
});

test("find-cli.sh needs no jq, python, perl, node or realpath to read the version", () => {
  const code = readFileSync(join(PLUGIN, "hooks/find-cli.sh"), "utf8")
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  for (const tool of ["jq", "python", "python3", "perl", "realpath", "readlink -f", "stat "]) assert.ok(!new RegExp(`(^|[\\s|;(])${tool.replace(/ /g, "\\s")}`, "m").test(code), tool);
});

// R4: the plugin's prompt hook and the delivery mode's copy of it (the same
// scripts in another folder, as `tidegap delivery on` installs them) run at
// once for one prompt. The built CLI's per-session delivery lock lets one of
// them print the notice; the other prints nothing and exits 0.
const CLI_ENTRY = join(ROOT, "packages/cli/dist/index.js");
const CORE_ENTRY = join(ROOT, "packages/core-ts/dist/index.js");

test("R4: the plugin's notice hook and a settings copy of it, started at once, print one notice and claim it once", { skip: !(existsSync(CLI_ENTRY) && existsSync(CORE_ENTRY)) && "needs the built CLI and core" }, async () => {
  const { TaskStore, SESSION_NOTICES_SINCE_META_KEY } = await import(CORE_ENTRY);
  const root = mkdtempSync(join(tmpdir(), "tidegap-two-carriers-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const copy = join(root, "home", ".tidegap", "hooks");
  for (const d of [bin, copy, join(home, ".tidegap", "sessions", "notices")]) mkdirSync(d, { recursive: true });
  for (const name of ["session-notice.sh", "find-cli.sh"]) copyFileSync(join(PLUGIN, "hooks", name), join(copy, name));
  writeFileSync(join(bin, "tidegap"), `#!/bin/sh\nexec '${sq(process.execPath)}' '${sq(CLI_ENTRY)}' "$@"\n`);
  chmodSync(join(bin, "tidegap"), 0o755);
  const store = new TaskStore({ dbPath: join(home, ".tidegap", "queue.db") });
  try {
    store.setMeta(SESSION_NOTICES_SINCE_META_KEY, "2026-01-01T00:00:00.000Z");
    for (let round = 1; round <= 3; round++) {
      const id = `t-r4-${round}`;
      store.upsert(
        {
          taskId: id,
          status: "completed",
          enqueuedAt: new Date(Date.now() - 600_000).toISOString(),
          completedAt: new Date().toISOString(),
          region: "FR",
          title: `title ${id}`,
          originSessionId: SID,
          bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", origin: { agent: "claude-code", via: "hook" } }),
        },
        { kind: "created", actor: "cli" },
      );
      writeFileSync(join(home, ".tidegap", "sessions", "notices", SID), "x\n");
      const runs = [NOTICE, join(copy, "session-notice.sh")].map((script) => {
        const child = spawn("/bin/sh", [script], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home } });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
        child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
        const done = new Promise((ok) => child.on("close", (code) => ok({ code, stdout, stderr })));
        return { child, done };
      });
      // Both shells wait on their input; it reaches them at the same moment.
      await new Promise((r) => setTimeout(r, 200));
      for (const r of runs) r.child.stdin.end(noticeInput());
      const outs = await Promise.all(runs.map((r) => r.done));
      for (const o of outs) assert.deepEqual([o.code, o.stderr], [0, ""]);
      assert.equal(outs.filter((o) => o.stdout.includes(id)).length, 1, `round ${round}: ${JSON.stringify(outs)}`);
      assert.equal(outs.filter((o) => o.stdout === "").length, 1);
      assert.equal(store.listTaskEvents(id).filter((e) => e.kind === "notified").length, 1);
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// Updates plan U6 (KTD14): the SessionStart hook prints the release check's
// sentence from the cache, once per session (a new session only), through
// the CLI it already runs: no second process, and no network call. A preload
// in NODE_OPTIONS records every socket connect and fetch the CLI makes.
test("session-start.sh with the built CLI prints the update sentence once per session and makes no network call", { skip: !(existsSync(CLI_ENTRY) && existsSync(CORE_ENTRY)) && "needs the built CLI and core" }, () => {
  const root = mkdtempSync(join(tmpdir(), "tidegap-update-line-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const netLog = join(root, "net.log");
  const preload = join(root, "net-guard.mjs");
  for (const d of [bin, join(home, ".tidegap")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "tidegap"), `#!/bin/sh\nexec '${sq(process.execPath)}' '${sq(CLI_ENTRY)}' "$@"\n`);
  chmodSync(join(bin, "tidegap"), 0o755);
  writeFileSync(join(home, ".tidegap", "update-check.json"), JSON.stringify({ checked_at: new Date().toISOString(), latest: "99.0.0", error_at: null, error: null }));
  writeFileSync(
    preload,
    [
      'import net from "node:net";',
      'import { appendFileSync } from "node:fs";',
      "const mark = (what) => appendFileSync(process.env.NET_LOG, `${what}\\n`);",
      'mark("loaded");',
      "const connect = net.Socket.prototype.connect;",
      'net.Socket.prototype.connect = function (...args) { mark("connect"); return connect.apply(this, args); };',
      "const f = globalThis.fetch;",
      'globalThis.fetch = (...args) => { mark("fetch"); return f(...args); };',
    ].join("\n"),
  );
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, NET_LOG: netLog, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
  const run = (source) => spawnSync("/bin/sh", [START], { input: startInput(source), encoding: "utf8", env });
  const { version } = JSON.parse(readFileSync(join(ROOT, "packages/cli/package.json"), "utf8"));
  const SENTENCE = `Tidegap 99.0.0 is out. You have ${version}. Update it the way you installed it.`;
  try {
    for (const source of ["startup", undefined]) {
      const r = run(source);
      assert.deepEqual([r.status, r.stderr], [0, ""], String(source));
      assert.equal(r.stdout.split("\n").filter((l) => l === SENTENCE).length, 1, `${source}: ${r.stdout}`);
    }
    for (const source of ["resume", "clear", "compact"]) {
      const r = run(source);
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], source);
    }
    const log = readFileSync(netLog, "utf8").split("\n").filter(Boolean);
    assert.ok(log.includes("loaded"), "the preload ran in the CLI");
    assert.deepEqual(log.filter((l) => l !== "loaded"), [], "no socket connect, no fetch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
