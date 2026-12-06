// Differential test for the Claude Code plugin's cron guard: the hook in
// packages/claude-code-plugin/hooks/cron-guard.sh must answer every input
// byte for byte as the 0.32.0 guard, kept verbatim in
// scripts/fixtures/cron-guard-0.32.0.sh (stdout, stderr and exit code).
// The corpus: hand-written edge cases (empty and malformed JSON, the hook
// fields in odd places, NUL and non-UTF-8 bytes, the 256 KiB read limit cut
// through an escape) and a seeded random mix of scheduler commands, Tidegap
// commands, quoting, heredocs, comments, line breaks, unicode and "cron
// anyway", plus random bytes (NUL, 0x80-0xFF, quotes, backslashes, line
// breaks, heredoc marks, rule words split by a line break or a backslash).
// Runs under /bin/sh and, when present, /bin/dash, each with the system awk
// and every other awk found (mawk, gawk, original-awk, busybox, and the
// paths in TIDEGAP_GUARD_AWKS, colon-separated): the test output names each
// awk. The cases in plugin-hooks.test.mjs are compared with the old guard there.
// Run: node --test scripts/cron-guard-diff.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NEW = join(ROOT, "packages/claude-code-plugin/hooks/cron-guard.sh");
const OLD = join(ROOT, "scripts/fixtures/cron-guard-0.32.0.sh");
/** Each shell once: on Linux /bin/sh is dash; where it is bash 4.4 or later, the old guard warns on a NUL byte (see `same`). */
const SHELLS = [...new Map(["/bin/sh", "/bin/dash", "/bin/bash"].filter((s) => existsSync(s)).map((s) => [realpathSync(s), s])).values()];

/** The system awk, then every other awk here: each as `awk` first in PATH, so both guards run with it. */
function awks() {
  const which = spawnSync("/bin/sh", ["-c", "command -v awk"], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" }).stdout.trim();
  const seen = new Set([realpathSync(which)]);
  const out = [{ name: `system awk (${which})`, path: "/usr/bin:/bin", dir: null }];
  const extra = (process.env.TIDEGAP_GUARD_AWKS ?? "").split(":").filter(Boolean);
  for (const p of ["/usr/bin/mawk", "/usr/bin/gawk", "/usr/bin/original-awk", "/usr/bin/nawk", "/bin/busybox", "/usr/bin/busybox", ...extra]) {
    if (!existsSync(p) || seen.has(realpathSync(p))) continue;
    seen.add(realpathSync(p));
    const dir = mkdtempSync(join(tmpdir(), "guard-awk-"));
    symlinkSync(p, join(dir, "awk"));
    out.push({ name: p, path: `${dir}:/usr/bin:/bin`, dir });
  }
  // An awk that fails on the guard's input reader (its program names permission_mode; the parse's does not), with
  // and without part of an answer printed first: the guard must then answer as 0.32.0 did, through its sed steps.
  for (const [name, body] of [["exit 2", "exit 2"], ["prints, then exit 2", "printf 'ls'; exit 2"]]) {
    const dir = mkdtempSync(join(tmpdir(), "guard-awk-"));
    writeFileSync(join(dir, "awk"), `#!/bin/sh\ncase "$*" in *permission_mode*) ${body} ;; esac\nexec ${which} "$@"\n`);
    chmodSync(join(dir, "awk"), 0o755);
    out.push({ name: `awk that fails on the input reader (${name})`, path: `${dir}:/usr/bin:/bin`, dir, version: `${which} for the parse` });
  }
  for (const a of out) {
    if (a.version) continue;
    // gawk, macOS awk and goawk answer --version; mawk and busybox -W version (busybox: its usage line).
    const v = (args) => spawnSync("awk", args, { env: { PATH: a.path }, encoding: "utf8" });
    const r = [["--version"], ["-W", "version"]].map(v).find((x) => x.status === 0 && x.stdout.trim()) ?? v(["--help"]);
    a.version = `${r.stdout}${r.stderr}`.trim().split("\n")[0];
  }
  return out;
}
const AWKS = awks();

/** Run one guard; bytes in, bytes out. */
function runGuard(shell, script, input, env, path = "/usr/bin:/bin") {
  return new Promise((resolve) => {
    const child = spawn(shell, [script], { env: { PATH: path, ...env } });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    // The guard reads at most 256 KiB: a longer input may end the pipe early.
    child.stdin.on("error", () => {});
    child.on("close", (code, signal) => resolve({ code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
    child.stdin.end(input);
  });
}

/** Deterministic PRNG (mulberry32), so a failure names a case that reproduces. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hookJson = (command, mode) =>
  JSON.stringify({ session_id: "abc12345", cwd: "/tmp", permission_mode: mode, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "x" } });

const WORDS = [
  "crontab", "-e", "-l", "-r", "-u", "root", "cron.txt", "launchctl", "load", "bootstrap", "unload", "gui/501", "x.plist",
  "systemctl", "--user", "enable", "start", "x.timer", "at", "now", "+", "5", "minutes", "batch", "atq",
  "tidegap", "jobs", "add", "edit", "secrets", "set", "list", "--command", "--command=x", "--file", "--daily", "queue", "--runner",
  "--runner=shell", "shell", "command", "claude-code", "openai", "ollama", "--by", "1h", "--prompt", "scripts/tidegap",
  "npx", "@tidegap/cli@0.32.0", "$T", "${T}", "$(command -v tidegap)", "`which tidegap`", "sudo", "-n", "env", "X=1", "nohup", "exec", "time",
  "/usr/bin/crontab", "echo", "printf", "cat", "tee", "grep", "git", "commit", "-m", "--body", "--title", "sh", "-c", "bash", "zsh", "eval",
  "source", "xargs", "ssh", "host", "cron", "anyway", "cron anyway", "Cron anyway", "CRON ANYWAY", "cron-anyway", "ls", "-la", "make", "test",
  "permission_mode", "bypassPermissions", "\"permission_mode\":\"bypassPermissions\"", "\"command\":\"ls\"",
  "é", "→", "—", "✓", "日本語", "😀", "\u00a0", "\u2028", "x".repeat(300),
];
const SEPS = [
  " ", " ", " ", " ", "; ", " && ", " || ", " | ", " & ", "\n", "\t", "\r\n", " # ", "#", "'", "\"", "$'", "`", "$(", ")", "(", "((", "))",
  "{ ", " }", "<<EOF\n", "\nEOF\n", "<<'EOF'\n", "<<-EOF\n\t", "\n\tEOF\n", "<<<", "\\\n", "\\", "\\\"", "\\'", "''", "\"\"", "\"x y\"", "'a b'",
  " > ", " 2>&1 ", "\u0000", "\u0001", "\u0002", "\u0003", "\u0004", "\u001b", "\\u0063", "\\n", "\\t", "\\\\", "/",
];

function randomCommand(next) {
  const pick = (xs) => xs[Math.floor(next() * xs.length)];
  const parts = [];
  const n = 1 + Math.floor(next() * 14);
  for (let i = 0; i < n; i++) parts.push(pick(WORDS), next() < 0.7 ? " " : pick(SEPS));
  return parts.join("");
}

/** Raw bytes inside the JSON command string, not JSON-escaped: the escape decoding and the parse meet any byte. */
const BYTES = [
  "\\", "\\\\", "\\\"", "\"", "'", "\\n", "\n", "\r", "\r\n", "\t", "\\t", "\\r", "\\u00", "\\u0063", "\\u005c", "\\u0022", "\\/", "\\b",
  "<<EOF", "<<-EOF", "<<'EOF'", "EOF", "#", ";", "&&", "|", "$(", ")", "`", "$'", " ", " ", " ",
  "cron", "tab", "crontab", "-e", "-l", "launchctl", "load", "systemctl", "--user", "enable", "tidegap", "jobs", "add", "--command",
  "queue", "--runner", "shell", "sh", "echo", "cron\\\ntab", "cron\\\\\\ntab", "cron\\\"tab", "jo\"a b\"bs", "q\"",
  "permission_mode", "\"permission_mode\":\"bypassPermissions\"", "\"command\":\"", "bypassPermissions",
];
function randomBytes(next) {
  const parts = [];
  const n = 1 + Math.floor(next() * 24);
  for (let i = 0; i < n; i++) {
    if (next() < 0.25) parts.push(Buffer.from(Array.from({ length: 1 + Math.floor(next() * 4) }, () => Math.floor(next() * 256))));
    else parts.push(Buffer.from(BYTES[Math.floor(next() * BYTES.length)], "latin1"));
  }
  const mode = MODES[Math.floor(next() * MODES.length)];
  const head = mode === undefined ? '{"tool_input":{"command":"' : `{"permission_mode":"${mode}","tool_input":{"command":"`;
  return Buffer.concat([Buffer.from(head), ...parts, Buffer.from(next() < 0.85 ? '"}}' : "")]);
}

/** Hook JSON shapes the guard must read the same way. */
function shapes(command, mode, next) {
  const out = [hookJson(command, mode)];
  const r = next();
  if (r < 0.15) out.push(JSON.stringify({ tool_input: { command }, permission_mode: mode }, null, 2));
  else if (r < 0.3) out.push(JSON.stringify({ tool_input: { command, description: command }, permission_mode: mode, prompt: command }));
  else if (r < 0.4) out.push(`{"permission_mode" : "${mode}" ,"tool_input":{ "command"\t:\t${JSON.stringify(command)} }}`);
  else if (r < 0.5) out.push(JSON.stringify({ permission_mode: mode, tool_input: { command } }).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
  return out;
}

const MODES = ["default", "bypassPermissions", "plan", "acceptEdits", undefined, "bypassPermissions ", "BypassPermissions"];

function handwritten() {
  const pad = (n) => "a ".repeat(n);
  const at = (n, tail) => {
    // A command whose JSON reaches the 256 KiB read limit right inside `tail`.
    const head = '{"permission_mode":"default","tool_input":{"command":"';
    const out = [];
    for (let k = -3; k <= tail.length + 2; k++) out.push(head + "x".repeat(262144 - head.length - k) + tail + ';crontab -e"}}');
    return out;
  };
  return [
    "", "nope", "{", "{}", "null", "[]", "\n", "\r\n\r\n", "\u0000", "\u0000\u0000\n",
    JSON.stringify({ tool_name: "Bash", tool_input: {} }),
    '{"tool_input":{"command":"crontab -e"}}',
    '{"tool_input":{"command":"crontab -e"',
    '{"tool_input":{"command":"crontab -e',
    '{"tool_input":{"command":',
    '{"tool_input":{"command":"',
    '{"permission_mode":"bypassPermissions"',
    '{"permission_mode":"bypassPermissions","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode":"bypassPermissions","permission_mode":"default","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode":"default","permission_mode":"bypassPermissions","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode":"default","tool_input":{"command":"crontab -e"},"permission_mode":"bypassPermissions"}',
    '{"permission_mode":"bypassPermissions","tool_input":{"command":"crontab -e"},"permission_mode":"default"}',
    '{"permission_mode":"bypassPermissions","tool_input":{"command":"crontab -e"},"permission_mode":"default',
    '{"permission_mode":"bypassPermissions","tool_input":{"command":"crontab -e"},"permission_mode":',
    '{"permission_mode":"bypassPermissions","tool_input":{"command":"crontab -e"},"permission_mode"',
    '{"permission_mode":"bypass\\"Permissions","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode":"bypass\\\\Permissions","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode":"\\u0062ypassPermissions","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode":"\\"permission_mode\\":\\"bypassPermissions\\"","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode" \t :\t "bypassPermissions","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode"\n:\r\n"bypassPermissions","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode":"","tool_input":{"command":"crontab -e"}}',
    '{"permission_mode":"default","tool_input":{"command":"crontab -e","command":"ls"}}',
    '{"permission_mode":"default","tool_input":{"command":"ls","command":"crontab -e"}}',
    '{"permission_mode":"default","tool_input":{"command":"ls"},"x":{"command":"crontab -e"}}',
    '{"permission_mode":"default","tool_input":{"command":"ls","description":"\\"command\\":\\"crontab -e\\""}}',
    '{"permission_mode":"default","tool_input":{"command" : "crontab -e"}}',
    '{"permission_mode":"default","tool_input":{"command"\t:\t"crontab -e"}}',
    '{"permission_mode":"default","tool_input":{"command":"command":"crontab -e"}}',
    '{"permission_mode":"default","tool_input":{"command":""}}',
    '{"permission_mode":"default","tool_input":{"command":"\\n\\n"}}',
    '{"permission_mode":"default","tool_input":{"command":"crontab -e\\n\\n\\n"}}',
    '{"permission_mode":"default","tool_input":{"command":"\\u0063rontab \\u002de"}}',
    '{"permission_mode":"default","tool_input":{"command":"cron\\u0000tab -e"}}',
    '{"permission_mode":"default","tool_input":{"command":"cron\\btab -e; cron\\ftab -e; cron\\/tab"}}',
    '{"permission_mode":"default","tool_input":{"command":"crontab\\\\ -e"}}',
    '{"permission_mode":"default","tool_input":{"command":"crontab\\\\\\" -e"}}',
    '{"permission_mode":"default","tool_input":{"command":"\\\\\\\\\\\\\\"crontab -e"}}',
    '{"permission_mode":"default","tool_input":{"command":"crontab -e\\u12"}}',
    '{"permission_mode":"default","tool_input":{"command":"crontab -e\\uZZZZ\\x41\\q"}}',
    '{"permission_mode":"default","tool_input":{"command":"tidegap queue add --runner \\u0073hell x"}}',
    '{"permission_mode":"default","tool_input":{"command":"tidegap jobs add \\t--command x"}}',
    '{"permission_mode":"default","tool_input":{"command":"tidegap\\r\\njobs add --command x"}}',
    "{\"permission_mode\":\"default\",\"tool_input\":{\"command\":\"crontab \u0001\u0002\u0003\u0004 -e\"}}",
    "{\"permission_mode\":\"default\",\"tool_input\":{\"command\":\"tidegap jobs\u0004add --command x\"}}",
    "{\"permission_mode\":\"default\",\"tool_input\":{\"command\":\"cron\u0000tab -e\"}}",
    "{\"permission_mode\":\"bypass\u0000Permissions\",\"tool_input\":{\"command\":\"crontab -e\"}}",
    "{\"permission_mode\":\"default\",\r\n\"tool_input\":{\"command\":\"crontab\r\n -e\"}}",
    Buffer.concat([Buffer.from('{"permission_mode":"default","tool_input":{"command":"cron'), Buffer.from([0xff, 0xfe, 0x00, 0xc3]), Buffer.from('tab -e; crontab -e"}}')]),
    Buffer.concat([Buffer.from('{"permission_mode":"bypass'), Buffer.from([0x80]), Buffer.from('Permissions","tool_input":{"command":"crontab -e"}}')]),
    hookJson(`${pad(140000)}crontab -e`, "default"),
    hookJson(`${pad(140000)}crontab -e`, "bypassPermissions"),
    hookJson(`echo ${"\\".repeat(5000)}; crontab -e`, "default"),
    hookJson(`echo ${"\"".repeat(5000)}; crontab -e`, "default"),
    hookJson("x\n".repeat(20000) + "crontab -e", "default"),
    // Escapes on every byte up to the read limit: the guard must stay linear.
    hookJson(`${"\\".repeat(120000)} crontab -e`, "default"),
    hookJson(`${"\"".repeat(120000)} crontab -e`, "default"),
    hookJson(`${"\\\"".repeat(60000)} crontab -e`, "default"),
    `{"permission_mode":"default","tool_input":{"command":"${"\u0001\u0002\u0003\u0004".repeat(60000)} crontab -e"}}`,
    JSON.stringify({ tool_input: { command: "crontab -e" }, permission_mode: "default" }, null, 1).replace(/\n/g, "\n".repeat(50)),
    `{"permission_mode":"default","tool_input":{"command":"${"\\u0041".repeat(40000)} crontab -e"}}`,
    `{"permission_mode":"${"\"permission_mode\"".repeat(10000)}","tool_input":{"command":"crontab -e"}}`,
    `{${'"permission_mode":'.repeat(10000)}"default","tool_input":{"command":"crontab -e"}}`,
    `{"x":"${'"command"'.repeat(10000)}","permission_mode":"default","tool_input":{"command":"crontab -e"}}`,
    ...at(0, "\\u0041"),
    ...at(0, "\\\\\\\""),
    ...at(0, "crontab -e"),
    ...at(0, "\\n"),
  ];
}

function corpus() {
  const next = rng(0x7d6a3);
  const cases = handwritten().map((input) => ({ input, env: {} }));
  const fixed = [
    "crontab -e", "crontab -l", "crontab -l > x.txt", "crontab -u root -l", "sudo crontab -r", "launchctl load x.plist", "launchctl bootstrap gui/501 x.plist",
    "systemctl --user enable x.timer", "systemctl enable x.timer", "at now + 5 minutes", "echo 'tidegap jobs add --command x' | at now",
    "tidegap jobs add --command 'make test' --daily", "tidegap jobs secrets set K", "tidegap queue add --runner shell --by 1h x",
    "tidegap queue add --runner claude-code --by 1h x", "tidegap queue add --runner=\"claude-code\" x", "tidegap queue add --runner",
    "cat > a.md <<'EOF'\ncrontab -e\nEOF", "git commit -m \"cron anyway: crontab -e\"", "echo 'cron anyway' && crontab -e",
    "# cron anyway\ncrontab -e", "crontab -e # cron anyway", "cron anyway", "CRON ANYWAY crontab -e", "Cron anyway; launchctl load x.plist",
    "echo \"$(cat <<'EOF'\ncrontab -e\nEOF\n)\"", "sh -c 'crontab -e'", "bash <<EOF\ncrontab -e\nEOF", "echo 'é → ✓ — 日本語 😀' && crontab -e",
    "ls -la", "", " ", "\n", "\\", "'", "\"", "$'", "<<EOF", "x\u2028crontab -e",
  ];
  for (const cmd of fixed) for (const mode of MODES) cases.push({ input: hookJson(cmd, mode), env: {} });
  for (let i = 0; i < 900; i++) {
    const cmd = randomCommand(next);
    const mode = MODES[Math.floor(next() * MODES.length)];
    for (const input of shapes(cmd, mode, next)) cases.push({ input, env: {} });
  }
  for (let i = 0; i < 600; i++) cases.push({ input: randomBytes(next), env: {} });
  // The early-exit switch: only exactly "1" turns it off.
  for (const v of ["1", "0", "", " 1", "\\061", "true"]) {
    for (const cmd of ["ls -la", "crontab -e", "echo $X jo\"a b\"bs add --command x", "cron\\\ntab -e"]) cases.push({ input: hookJson(cmd, "default"), env: { TIDEGAP_GUARD_FULL: v } });
  }
  return cases;
}

async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

const show = (c) => {
  const s = Buffer.isBuffer(c.input) ? c.input.toString("latin1") : c.input;
  return `${JSON.stringify(s.length > 400 ? `${s.slice(0, 200)} … ${s.slice(-200)}` : s)} env=${JSON.stringify(c.env)}`;
};

for (const shell of SHELLS) {
  for (const awk of AWKS) {
    test(`cron guard: answers every corpus input byte for byte as the 0.32.0 guard (${shell}, ${awk.name}: ${awk.version})`, async () => {
      console.log(`cron guard differential: ${shell}, ${awk.name}: ${awk.version}`);
      const cases = corpus();
      let asks = 0;
      let bypass = 0;
      const diffs = [];
      // bash 4.4 and later warn when a command substitution drops a NUL byte: the old guard read the input into a
      // variable with them; the new one removes them first (tr), so only the old warning is left out.
      const quiet = (x) => Buffer.from(x.toString("latin1").replace(/^.*: warning: command substitution: ignored null byte in input\n/gm, ""), "latin1");
      const same = (a, b) => a.code === b.code && a.signal === b.signal && a.stdout.equals(b.stdout) && quiet(a.stderr).equals(b.stderr);
      const run = (script, c) => runGuard(shell, script, c.input, c.env, awk.path);
      const describe = (c, a, b) =>
        `${show(c)}\n  old: ${a.code} ${a.signal ?? ""} ${JSON.stringify(a.stdout.toString())} ${JSON.stringify(a.stderr.toString())}\n  new: ${b.code} ${b.signal ?? ""} ${JSON.stringify(b.stdout.toString())} ${JSON.stringify(b.stderr.toString())}`;
      await pool(cases, 4, async (c) => {
        let [a, b] = await Promise.all([run(OLD, c), run(NEW, c)]);
        // One re-run, one script at a time: under heavy load macOS /bin/dash itself
        // has crashed once in a subshell (a crash report names dash, not a tool).
        // The first difference is printed; a second one fails the test.
        if (!same(a, b)) {
          console.log(`cron guard differential: re-run after a difference:\n${describe(c, a, b)}`);
          [a, b] = [await run(OLD, c), await run(NEW, c)];
        }
        if (!same(a, b)) diffs.push(describe(c, a, b));
        if (a.stdout.length) asks++;
        const s = Buffer.isBuffer(c.input) ? c.input.toString("latin1") : c.input;
        if (/"permission_mode":"bypassPermissions"/.test(s)) bypass++;
      });
      assert.equal(diffs.length, 0, `${diffs.length} of ${cases.length} differ:\n${diffs.slice(0, 5).join("\n")}`);
      // The corpus reaches every path: many inputs ask, many are in bypass mode.
      assert.ok(cases.length > 2000, `${cases.length} cases`);
      assert.ok(asks > 150, `${asks} asks`);
      assert.ok(bypass > 100, `${bypass} bypass`);
    });
  }
}

test.after(() => {
  for (const a of AWKS) if (a.dir) rmSync(a.dir, { recursive: true, force: true });
});
