// Tests for the QA harness environment: the real-home refusal and the
// isolation proof. Run: node --test scripts/qa/env.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

import { afternoonZone, assertNotRealHome, assertPortBase, compareProof, CORE, createQaEnv, settingsFingerprint, launchdFingerprint, ledgerFingerprint, parseArgs, REAL_HOME, snapshotRealState, stepSelected } from "./env.mjs";

test("refuses the real home, its parents and the root", () => {
  assert.throws(() => assertNotRealHome(REAL_HOME), /refusing/);
  assert.throws(() => assertNotRealHome(`${REAL_HOME}/`), /refusing/);
  assert.throws(() => assertNotRealHome(dirname(REAL_HOME)), /refusing/);
  assert.throws(() => assertNotRealHome("/"), /refusing/);
  assert.throws(() => assertNotRealHome("/fake/home", "/fake/home"), /refusing/);
});

test("accepts a temp home and a sibling of the real home", () => {
  assert.doesNotThrow(() => assertNotRealHome(join(tmpdir(), "tidegap-qa", "cli-1234")));
  assert.doesNotThrow(() => assertNotRealHome("/fake/home-qa", "/fake/home"));
});

test("a home inside the real home is allowed only when it is not the home itself", () => {
  // The guard is about the resolved home being the real one (or above it);
  // a subdirectory cannot see ~/.tidegap through homedir().
  assert.doesNotThrow(() => assertNotRealHome(join(REAL_HOME, "qa-sub")));
});

test("createQaEnv: temp HOME, no secrets, shimmed launchctl", () => {
  const base = mkdtempSync(join(tmpdir(), "tidegap-qa-env-test-"));
  const saved = { ...process.env };
  process.env.ANTHROPIC_API_KEY = "sk-should-go";
  process.env.TIDEGAP_TELEGRAM_BOT_TOKEN = "1:should-go";
  process.env.CLAUDECODE = "1";
  try {
    const qa = createQaEnv({ stream: "t", portBase: 47901, baseDir: base });
    assert.equal(qa.env.HOME, qa.home);
    assert.ok(qa.home.startsWith(base));
    assert.notEqual(qa.env.HOME, REAL_HOME);
    assert.equal(qa.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(qa.env.TIDEGAP_TELEGRAM_BOT_TOKEN, undefined);
    assert.equal(qa.env.CLAUDECODE, undefined);
    assert.equal(qa.env.TIDEGAP_USAGE, "off");
    assert.equal(qa.env.TIDEGAP_QA_SERVICE_MANAGER, "700");
    assert.equal(qa.env.TIDEGAP_TELEGRAM_API_BASE, "http://127.0.0.1:47951");
    assert.deepEqual(qa.ports, { ui: 47901, tg: 47951, sink: 47961, smtp: 47971 });
    assert.equal(qa.env.TIDEGAP_PUSHOVER_API_BASE, "http://127.0.0.1:47961");
    assert.ok(qa.env.TIDEGAP_SHORTCUTS_BIN.endsWith("fake-shortcuts/shortcuts"));
    const res = spawnSync("launchctl", ["print", "gui/501/com.tidegap.qa-shim-probe"], { env: qa.env, encoding: "utf8" });
    assert.equal(res.status, 113);
    spawnSync("launchctl", ["bootout", "gui/501/com.tidegap.qa-shim-probe"], { env: qa.env });
    assert.deepEqual(qa.shimCalls(), ["launchctl print gui/501/com.tidegap.qa-shim-probe", "launchctl bootout gui/501/com.tidegap.qa-shim-probe"]);
    qa.dispose();
  } finally {
    process.env = saved;
    rmSync(base, { recursive: true, force: true });
  }
});

test("createQaEnv refuses the real default port", () => {
  assert.throws(() => createQaEnv({ stream: "t", portBase: 47821, baseDir: tmpdir() }), /47821/);
});

test("a port base whose derived ports reach the real default port is refused before anything starts", () => {
  const base = mkdtempSync(join(tmpdir(), "tg-qa-ports-"));
  try {
    // +50 (fake Telegram), +70 (SMTP), +9 (Settings flow), +100 (MCP fake API) land on 47821.
    for (const [portBase, what] of [[47771, "tg"], [47751, "smtp"], [47812, "settingsFlow"], [47811, "notificationsSink"], [47761, "sink"], [47721, "mcpApi"]]) {
      assert.throws(() => createQaEnv({ stream: "t", portBase, baseDir: base }), (err) => err.message.includes(`the ${what} port`) && err.message.includes("47821"), String(portBase));
    }
    // Nothing was made for a refused base.
    assert.deepEqual(readdirSync(base), []);
    assert.throws(() => assertPortBase(80), /not a usable port/);
    assert.throws(() => assertPortBase(Number.NaN), /not a usable port/);
    // The defaults pass: the flows' 47701, the shots' 47690, the CLI streams' 47901.
    for (const ok of [47701, 47690, 47901, 47822]) assert.doesNotThrow(() => assertPortBase(ok));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

const PRINT = (args, extra = "") => `gui/501/com.tidegap.tick = {
\tactive count = 0
\tpath = /Users/x/Library/LaunchAgents/com.tidegap.tick.plist
\ttype = LaunchAgent
\tstate = not running
\tprogram = /usr/local/bin/node
\targuments = {
${args.map((a) => `\t\t${a}`).join("\n")}
\t}
\truns = 229
\tpid = 0
${extra}\trun interval = 300 seconds
}`;

test("launchd fingerprint ignores state, runs and pid but sees the program", () => {
  const a = launchdFingerprint(0, PRINT(["node", "tidegap", "tick"]));
  const b = launchdFingerprint(0, PRINT(["node", "tidegap", "tick"]).replace("runs = 229", "runs = 230").replace("not running", "running"));
  const c = launchdFingerprint(0, PRINT(["node", "/tmp/qa/tidegap", "tick"]));
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(launchdFingerprint(113, ""), "absent:113");
});

function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), "tidegap-qa-proof-"));
  mkdirSync(join(home, ".tidegap"), { recursive: true });
  mkdirSync(join(home, ".config", "tidegap"), { recursive: true });
  writeFileSync(join(home, ".tidegap", "queue.db"), "db");
  writeFileSync(join(home, ".config", "tidegap", "env"), "A=1\n");
  return home;
}

test("proof: unchanged when nothing is touched", () => {
  const home = fakeHome();
  const launchctl = () => ({ status: 0, stdout: PRINT(["tick"]) });
  const before = snapshotRealState({ home, uid: 501, launchctl });
  const after = snapshotRealState({ home, uid: 501, launchctl });
  assert.ok(compareProof(before, after).every((p) => p.status === "unchanged"));
  assert.equal(before["~/.claude/settings.json"], "absent");
  rmSync(home, { recursive: true, force: true });
});

test("proof: a touched file, a new file and an unloaded job are changed", () => {
  const home = fakeHome();
  let loaded = true;
  const launchctl = ([, target]) =>
    loaded || target.endsWith(".channels") ? { status: 0, stdout: PRINT(["tick"]) } : { status: 113, stdout: "" };
  const before = snapshotRealState({ home, uid: 501, launchctl });
  const later = new Date(Date.now() + 5_000);
  utimesSync(join(home, ".tidegap", "queue.db"), later, later);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), "{}");
  loaded = false;
  const after = snapshotRealState({ home, uid: 501, launchctl });
  const status = Object.fromEntries(compareProof(before, after).map((p) => [p.item, p.status]));
  assert.deepEqual(status, {
    "~/.tidegap/queue.db": "changed",
    "~/.config/tidegap/env": "unchanged",
    "~/.config/tidegap/channel-secrets.json": "unchanged",
    "~/.config/tidegap/job-secrets.json": "unchanged",
    "~/.claude/settings.json": "changed",
    "~/.tidegap/queue.db harness rows": "unchanged",
    "launchd com.tidegap.tick": "changed",
    "launchd com.tidegap.channels": "unchanged",
  });
  rmSync(home, { recursive: true, force: true });
});

test("proof: Claude Code's own settings writes are no change; a hook, permission or env edit is", () => {
  const home = fakeHome();
  const launchctl = () => ({ status: 113, stdout: "" });
  mkdirSync(join(home, ".claude"));
  const file = join(home, ".claude", "settings.json");
  const write = (v) => writeFileSync(file, JSON.stringify(v, null, 2));
  const base = { hooks: { Stop: [{ hooks: [{ type: "command", command: "x.sh" }] }] }, permissions: { allow: ["Bash(ls)"] }, env: { A: "1" }, enabledPlugins: { "a@m": true }, feedbackSurveyState: { n: 1 } };
  write(base);
  const settingsStatus = (edit) => {
    write(base);
    const before = snapshotRealState({ home, launchctl });
    edit();
    const after = snapshotRealState({ home, launchctl });
    return compareProof(before, after).find((p) => p.item === "~/.claude/settings.json").status;
  };
  // Claude Code rewrites: plugins, marketplaces, survey state, a new plugin key, key order and spacing.
  assert.equal(settingsStatus(() => write({ ...base, enabledPlugins: { "a@m": false, "b@m": true } })), "unchanged");
  assert.equal(settingsStatus(() => write({ ...base, extraKnownMarketplaces: { m: { source: { source: "github", repo: "o/r" } } }, pluginUpdatedAt: 5 })), "unchanged");
  assert.equal(settingsStatus(() => write({ feedbackSurveyState: { n: 2 }, env: base.env, permissions: base.permissions, hooks: base.hooks, enabledPlugins: base.enabledPlugins })), "unchanged");
  assert.equal(settingsStatus(() => writeFileSync(file, JSON.stringify(base))), "unchanged");
  // A product or harness edit: a hook, a permission, an env value, a statusLine, the file gone or broken.
  assert.equal(settingsStatus(() => write({ ...base, hooks: {} })), "changed");
  assert.equal(settingsStatus(() => write({ ...base, permissions: { allow: [] } })), "changed");
  assert.equal(settingsStatus(() => write({ ...base, env: { A: "2" } })), "changed");
  assert.equal(settingsStatus(() => write({ ...base, statusLine: { type: "command", command: "tidegap usage" } })), "changed");
  assert.equal(settingsStatus(() => rmSync(file)), "changed");
  assert.equal(settingsStatus(() => writeFileSync(file, "{not json")), "changed");
  // A file that cannot be read is not taken for a removed one.
  write(base);
  chmodSync(file, 0o000);
  if (process.getuid?.() !== 0) assert.equal(settingsFingerprint(file), "unreadable:EACCES");
  chmodSync(file, 0o600);
  assert.equal(settingsFingerprint(join(home, "none.json")), "absent");
  // The fingerprint never carries the content.
  write({ ...base, env: { SECRET_VALUE: "do-not-print" } });
  assert.match(settingsFingerprint(file), /^json:[0-9a-f]{16}$/);
  writeFileSync(file, "do-not-print");
  assert.match(settingsFingerprint(file), /^raw:[0-9a-f]{16}$/);
  rmSync(home, { recursive: true, force: true });
});

test("proof: a size change with the same mtime is changed", () => {
  const home = fakeHome();
  const launchctl = () => ({ status: 113, stdout: "" });
  const file = join(home, ".config", "tidegap", "env");
  const t = new Date(Date.now() - 60_000);
  utimesSync(file, t, t);
  const before = snapshotRealState({ home, launchctl });
  writeFileSync(file, "A=12\n");
  utimesSync(file, t, t);
  const after = snapshotRealState({ home, launchctl });
  assert.equal(compareProof(before, after).find((p) => p.item === "~/.config/tidegap/env").status, "changed");
  rmSync(home, { recursive: true, force: true });
});

test("ledger fingerprint sees a harness row written to the WAL, ignores other rows", (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite");
  if (!sqlite?.DatabaseSync) return t.skip("node:sqlite is unavailable");
  const dir = mkdtempSync(join(tmpdir(), "tidegap-qa-ledger-test-"));
  const path = join(dir, "queue.db");
  const db = new sqlite.DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    db.exec("CREATE TABLE tasks (task_id TEXT PRIMARY KEY, title TEXT, origin_cwd TEXT); CREATE TABLE channels (id TEXT PRIMARY KEY, config_json TEXT NOT NULL);");
    db.exec("INSERT INTO tasks VALUES ('owner-1', 'owner work', '/work')");
    const before = ledgerFingerprint(path);
    assert.match(before, /^rows:0:0:/);
    db.exec("INSERT INTO tasks VALUES ('owner-2', 'more owner work', '/work')");
    assert.equal(ledgerFingerprint(path), before);
    db.exec("INSERT INTO tasks VALUES ('leak-1', 'qa later', '/tmp/x')");
    db.exec(`INSERT INTO channels VALUES ('ch-1', '{"chat_id":1001}')`);
    const after = ledgerFingerprint(path);
    assert.match(after, /^rows:1:1:/);
    assert.notEqual(after, before);
    assert.equal(ledgerFingerprint(join(dir, "missing.db")), "absent");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proof: the owner's own write to the real ledger is not a breach; a harness row there still is", (t) => {
  const sqlite = process.getBuiltinModule?.("node:sqlite");
  if (!sqlite?.DatabaseSync) return t.skip("node:sqlite is unavailable");
  const home = mkdtempSync(join(tmpdir(), "tidegap-qa-owner-"));
  mkdirSync(join(home, ".tidegap"));
  const db = new sqlite.DatabaseSync(join(home, ".tidegap", "queue.db"));
  const launchctl = () => ({ status: 113, stdout: "" });
  const ledger = (before, after) => Object.fromEntries(compareProof(before, after).map((p) => [p.item, p.status]))["~/.tidegap/queue.db"];
  try {
    db.exec("CREATE TABLE tasks (task_id TEXT PRIMARY KEY, title TEXT, origin_cwd TEXT); CREATE TABLE channels (id TEXT PRIMARY KEY, config_json TEXT NOT NULL);");
    const before = snapshotRealState({ home, uid: 501, launchctl });
    // The owner's tick writes its own row: the file changes, the harness rows do not.
    db.exec("INSERT INTO tasks VALUES ('owner-1', 'nightly report', '/work')");
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(home, ".tidegap", "queue.db"), later, later);
    const owner = snapshotRealState({ home, uid: 501, launchctl });
    assert.notEqual(owner["~/.tidegap/queue.db"], before["~/.tidegap/queue.db"]);
    assert.equal(ledger(before, owner), "owner");
    assert.ok(compareProof(before, owner).every((p) => p.status !== "changed"));
    // A harness task in the real ledger is a breach, whoever else wrote.
    db.exec("INSERT INTO tasks VALUES ('leak-1', 'qa later', '/tmp/tidegap-qa/x')");
    const leak = snapshotRealState({ home, uid: 501, launchctl });
    assert.equal(ledger(before, leak), "changed");
    assert.equal(compareProof(before, leak).find((p) => p.item === "~/.tidegap/queue.db harness rows").status, "changed");
    // Rows that cannot be read prove nothing: the file change stays a breach.
    assert.equal(ledger({ ...before, "~/.tidegap/queue.db harness rows": "unreadable" }, { ...owner, "~/.tidegap/queue.db harness rows": "unreadable" }), "changed");
    // A ledger that appears is a breach.
    assert.equal(ledger({ ...before, "~/.tidegap/queue.db": "absent" }, owner), "changed");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("gate forwards --stream, --port-base and --log-dir to the area script", () => {
  const dir = mkdtempSync(join(tmpdir(), "tidegap-gate-fwd-"));
  try {
    spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "gate.mjs"), "docs", "--", "--stream", "fwd-probe", "--port-base", "47955", "--log-dir", dir, "--no-measure"], {
      encoding: "utf8",
      // The area script makes its QA home under tmpdir(); keep it in `dir` too.
      env: { ...process.env, TMPDIR: dir },
    });
    assert.ok(existsSync(join(dir, "fwd-probe.log")), "log named after the forwarded --stream lands in the forwarded --log-dir");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--only keeps the listed cases and the groups that end in a dot", () => {
  assert.deepEqual(parseArgs([]).only, []);
  const { only } = parseArgs(["--only", "S15.2, S16."]);
  assert.deepEqual(only, ["S15.2", "S16."]);
  assert.equal(stepSelected([], "S2.1"), true);
  assert.equal(stepSelected(only, "S15.2"), true);
  assert.equal(stepSelected(only, "S15.13"), false);
  assert.equal(stepSelected(only, "S16.2"), true);
  assert.equal(stepSelected(only, "S1.1"), false);
});

test("afternoonZone: the local time is 14:xx at every hour of the day", () => {
  const day = Date.parse("2026-12-05T00:00:00Z");
  for (let m = 0; m < 24 * 60; m += 15) {
    const now = day + m * 60_000;
    const zone = afternoonZone(now);
    const format = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" });
    assert.equal(format.format(now), "14", new Date(now).toISOString());
    // The canonical name: the page sends what Intl resolves, and S15.2 expects this exact name back.
    assert.equal(format.resolvedOptions().timeZone, zone, new Date(now).toISOString());
  }
});

/**
 * Creates the jobs steps' daily 00:00-08:00 job every 15 minutes of one day,
 * in `zoneAt(now)`, and returns the times run now refuses it: its planned run
 * is due within 5 minutes. The scheduler picks the cleanest hour with a pinned
 * tie-break, as when the band's random pick lands on the current hour.
 */
async function refusedRunNow(t, zoneAt) {
  const core = await import(pathToFileURL(CORE).href);
  const day = Date.parse("2026-12-05T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: day });
  const dir = mkdtempSync(join(tmpdir(), "tidegap-qa-zone-"));
  const s = new core.Scheduler({ dbPath: join(dir, "queue.db"), feed: core.mockGridFeed(), signing: false, rng: () => 0, defaultRegion: "FR" });
  const refused = [];
  try {
    for (let m = 0; m < 24 * 60; m += 15) {
      const now = day + m * 60_000;
      t.mock.timers.setTime(now);
      const job = await core.createJob(
        s,
        { title: `qa zone ${m}`, cadence: { kind: "daily" }, window: { start: "00:00", end: "08:00" }, timeZone: zoneAt(now), template: { runner: "prompt", prompt: "qa", provider: "anthropic", tools: "none" } },
        { actor: "cli" },
      );
      if (core.runNowRefusal(s.ledger(), job, now)) refused.push(new Date(now).toISOString().slice(11, 16));
    }
  } finally {
    s.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
  return refused;
}

test("the jobs steps' zone: run now is offered on a new 00:00-08:00 job at every hour of the day", async (t) => {
  assert.deepEqual(await refusedRunNow(t, afternoonZone), []);
});

test("the sweep sees the break: in a fixed zone the same job is refused while its window is open", async (t) => {
  const refused = await refusedRunNow(t, () => "UTC");
  assert.ok(refused.length > 0 && refused.every((hm) => hm < "08:00"), `refused at ${refused.join(" ")}`);
});
