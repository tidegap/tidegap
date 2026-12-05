import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "..", "..", "claude-code-plugin", "hooks", "session-capture.sh");
const INPUT = join(here, "fixtures", "hook-input");
const FIRST = "11111111-2222-4333-8444-555555555555";
const SECOND = "aa11bb22-0000-4000-8000-000000000001";

/**
 * A fake `ps` that answers from $FAKE_PS_TABLE ("pid ppid comm" lines). The
 * row `*` answers for any pid not listed (the script's real parent pid).
 */
const FAKE_PS = `#!/bin/sh
fields=; pid=
while [ $# -gt 0 ]; do
  case $1 in
    -o) fields=$2; shift 2 ;;
    -p) pid=$2; shift 2 ;;
    *) shift ;;
  esac
done
row=$(awk -v p="$pid" '$1 == p { print; exit }' "$FAKE_PS_TABLE")
if [ "$fields" = "pid=" ]; then
  [ -n "\${FAKE_PS_LOG:-}" ] && echo "$pid" >> "$FAKE_PS_LOG"
  [ -n "$row" ] || exit 1
  echo "$pid"
  exit 0
fi
[ -n "$row" ] || row=$(awk '$1 == "*" { print; exit }' "$FAKE_PS_TABLE")
[ -n "$row" ] || exit 1
rest=$(echo "$row" | awk '{ $1 = ""; sub(/^ /, ""); print }')
case $fields in
  uid=*) echo "\${FAKE_PS_UID:-$(id -u)} $rest" ;;
  *) echo "$rest" ;;
esac
`;

let root: string;
let home: string;
let bin: string;
let table: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tidegap-capture-hook-"));
  home = join(root, "home");
  bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(bin, "ps"), FAKE_PS);
  chmodSync(join(bin, "ps"), 0o755);
  table = join(root, "ps-table");
  // The hook's shell (any pid) -> sh 300 -> claude 200.
  setChain(["* 300 sh", "300 200 sh", "200 1 /Users/u/.local/bin/claude"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function setChain(rows: string[]): void {
  writeFileSync(table, `${rows.join("\n")}\n`);
}

function hook(mode: "start" | "end", fixture: string, env: Record<string, string> = {}) {
  const out = spawnSync("sh", [SCRIPT, mode], {
    input: readFileSync(join(INPUT, fixture), "utf8"),
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, FAKE_PS_TABLE: table, CLAUDE_PROJECT_DIR: "/work/app", ...env },
  });
  return { code: out.status, stdout: out.stdout, stderr: out.stderr };
}

const sessions = () => join(home, ".tidegap", "sessions");
const capture = (pid: number) => join(sessions(), `claude-${pid}.json`);
const read = (pid: number) => JSON.parse(readFileSync(capture(pid), "utf8")) as Record<string, unknown>;

// Every case spawns sh and a fake ps several times; a loaded machine needs more than 5 s.
describe("session-capture.sh", { timeout: 30_000 }, () => {
  it("passes sh -n", () => {
    expect(spawnSync("sh", ["-n", SCRIPT]).status).toBe(0);
  });

  it("start writes the capture file of the ancestor claude", () => {
    const r = hook("start", "startup.json");
    expect(r).toMatchObject({ code: 0, stdout: "" });
    const file = read(200);
    expect(file).toMatchObject({ v: 1, pid: 200, session_id: FIRST, project_dir: "/work/app" });
    expect(file.hook).toMatchObject({
      session_id: FIRST,
      transcript_path: `/home/u/.claude/projects/-work-app/${FIRST}.jsonl`,
      cwd: "/work/app/sub",
      source: "startup",
    });
    expect(typeof file.written_at).toBe("string");
  });

  it("writes the file 0600 in a 0700 directory and leaves no temp file", () => {
    hook("start", "startup.json");
    expect(statSync(capture(200)).mode & 0o777).toBe(0o600);
    expect(statSync(sessions()).mode & 0o777).toBe(0o700);
    expect(readdirSync(sessions())).toEqual(["claude-200.json"]);
  });

  it("escapes the project directory as JSON text", () => {
    hook("start", "startup.json", { CLAUDE_PROJECT_DIR: '/work/a "b"\\c' });
    expect(read(200).project_dir).toBe('/work/a "b"\\c');
  });

  it("start after /clear replaces the content for the same pid", () => {
    hook("start", "startup.json");
    hook("start", "clear.json");
    expect(read(200)).toMatchObject({ session_id: SECOND, hook: { source: "clear" } });
  });

  it("end with the file's session deletes it and leaves another pid's file alone", () => {
    hook("start", "startup.json");
    setChain(["* 300 sh", "300 201 sh", "201 1 claude", "200 1 claude"]);
    hook("start", "clear.json");
    setChain(["* 300 sh", "300 200 sh", "200 1 claude", "201 1 claude"]);
    const r = hook("end", "end.json");
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(existsSync(capture(200))).toBe(false);
    expect(read(201).session_id).toBe(SECOND);
  });

  it("an end for the old session after /clear keeps the new one", () => {
    hook("start", "startup.json");
    hook("start", "clear.json");
    hook("end", "end.json");
    expect(read(200).session_id).toBe(SECOND);
  });

  it("writes nothing when no claude is within 6 levels", () => {
    setChain(["* 301 sh", "301 302 sh", "302 303 sh", "303 304 sh", "304 305 sh", "305 306 sh", "306 307 sh", "307 1 claude"]);
    const r = hook("start", "startup.json");
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(existsSync(sessions())).toBe(false);
  });

  it("skips a claude ancestor that runs as another user", () => {
    const r = hook("start", "startup.json", { FAKE_PS_UID: "0" });
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(existsSync(sessions())).toBe(false);
  });

  it("malformed stdin exits 0 silently and writes nothing", () => {
    const r = hook("start", "malformed.txt");
    expect(r).toMatchObject({ code: 0, stdout: "" });
    expect(existsSync(capture(200))).toBe(false);
    expect(hook("end", "malformed.txt")).toMatchObject({ code: 0, stdout: "" });
  });

  it("removes a stale file whose pid no longer runs", () => {
    mkdirSync(sessions(), { recursive: true });
    // Above the highest pid macOS and Linux hand out: it never runs.
    writeFileSync(join(sessions(), "claude-4194399.json"), "{}");
    hook("start", "startup.json");
    expect(readdirSync(sessions()).sort()).toEqual(["claude-200.json"]);
  });

  it("keeps the files of live pids of this user without starting ps for them", () => {
    const live = Array.from({ length: 3 }, () => spawn("sleep", ["30"], { stdio: "ignore" }));
    try {
      mkdirSync(sessions(), { recursive: true });
      const pids = live.map((c) => c.pid!);
      for (const p of pids) writeFileSync(capture(p), "{}");
      writeFileSync(join(sessions(), "claude-4194399.json"), "{}");
      const log = join(root, "ps-log");
      hook("start", "startup.json", { FAKE_PS_LOG: log });
      expect(readdirSync(sessions()).sort()).toEqual([...pids.map((p) => `claude-${p}.json`), "claude-200.json"].sort());
      // Only the gone pid reached ps.
      expect(readFileSync(log, "utf8")).toBe("4194399\n");
    } finally {
      for (const c of live) c.kill("SIGKILL");
    }
  });

  it("asks ps, as before, about a pid it cannot signal: a file ps still sees stays", () => {
    // Pid 1 runs as root; for a non-root user `kill -0 1` fails with EPERM.
    setChain(["* 300 sh", "300 200 sh", "200 1 /Users/u/.local/bin/claude", "1 0 launchd"]);
    mkdirSync(sessions(), { recursive: true });
    writeFileSync(capture(1), "{}");
    hook("start", "startup.json");
    expect(existsSync(capture(1))).toBe(true);
  });

  it("asks ps alone about a pid kill could read as a process group or wrap to one", () => {
    mkdirSync(sessions(), { recursive: true });
    const odd = ["0", "00", "4294967296"];
    for (const n of odd) writeFileSync(join(sessions(), `claude-${n}.json`), "{}");
    const log = join(root, "ps-log");
    hook("start", "startup.json", { FAKE_PS_LOG: log });
    // The fake ps has no row for them: removed, as ps decided before.
    expect(readdirSync(sessions())).toEqual(["claude-200.json"]);
    expect(readFileSync(log, "utf8").trim().split("\n").sort()).toEqual([...odd].sort());
  });

  it("skips a file whose name holds no pid", () => {
    mkdirSync(sessions(), { recursive: true });
    writeFileSync(join(sessions(), "claude-abc.json"), "{}");
    hook("start", "startup.json");
    expect(readdirSync(sessions()).sort()).toEqual(["claude-200.json", "claude-abc.json"]);
  });

  it("never prints to stdout, even without HOME or ps", () => {
    expect(hook("start", "startup.json", { HOME: "" }).stdout).toBe("");
    const r = spawnSync("/bin/sh", [SCRIPT, "start"], {
      input: readFileSync(join(INPUT, "startup.json"), "utf8"),
      encoding: "utf8",
      env: { PATH: "/nonexistent", HOME: home },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });
});
