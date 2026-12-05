// The perf workloads: what Tidegap pays on its most frequent paths.
//
// A workload is a command line plus env, stdin and a ledger size. Ledger
// "-" means the workload does not read a seeded ledger (it runs in the
// empty home). Fields:
//
//   id, area, title          names; `area` matches a budget file
//   ledgers                  ["0", "1k", "20k"] or ["-"]
//   argv(ctx, home, ledger)  the command line; argv[0] is looked up on PATH
//   stdin(ctx, home, ledger) the input, default none
//   setup / beforeRun / teardown (ctx, home, ledger, state)  untimed steps
//   run(ctx, home, ledger, { mode })  a workload that drives a process
//                            itself (daemons, servers, the waiter): returns
//                            { metrics, notes }; mode is "count" (probes on)
//                            or "time" (probes off)
//   node                     true when the measured program is Node, so the
//                            Node-only metrics are expected
//   reportOnly               measured and printed, never budgeted
//   ciSkip                   left out of `--check` unless named by `--only`
//   available(ctx)           a reason string when it cannot run here
//
// The tick, page server and channels daemon command lines can be replaced
// (TIDEGAP_PERF_TICK_CMD, TIDEGAP_PERF_UI_CMD, TIDEGAP_PERF_CHANNELS_CMD,
// and TIDEGAP_PERF_MCP_CMD for the MCP server), so a daemon written in
// another language is measured by the same workloads and budgets.

import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { round } from "./report.mjs";
import { copyLedger } from "./seed.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

/** A synthetic Claude Code session id (the repo's fixture id). */
export const SESSION = "11111111-2222-4333-8444-555555555555";
const ALL = ["0", "1k", "20k"];
const SEEDED = ["1k", "20k"];

const pad = (s, n) => (s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length));
/** A command line `n` bytes long, made of `unit` repeated. */
const repeatTo = (unit, n) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

const CMD_167 = pad("git -C project log --oneline -20 && npm run build --workspace packages/web 2>&1 | tail -40 && ls -la dist/assets | head -20 && echo done", 167);
const CMD_5K = repeatTo("ls -la src/components/settings && wc -l src/components/settings/*.ts | sort -n | tail -5; ", 5500);
const CMD_200K_HEREDOC = `cat > notes.txt <<'EOF'\n${repeatTo("Line of release notes about the storage layer and the channels suite.\n", 200_000)}EOF`;
const CMD_200K_PLAIN = repeatTo("ls -la project/src/module && ", 200_000).replace(/ && $/, "");
const CMD_ASK = "crontab -l > cron.txt; echo '0 3 * * * backup.sh' >> cron.txt; crontab cron.txt";

const bashInput = (command, mode = "default") =>
  JSON.stringify({ session_id: SESSION, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, permission_mode: mode, cwd: "/home/perf/project" });
const sessionInput = (extra = {}) => JSON.stringify({ session_id: SESSION, ...extra });

/** Splits an override command line on whitespace (no quoting). */
export function overrideArgv(value) {
  return value ? value.trim().split(/\s+/) : undefined;
}

const cli = (...args) => (ctx) => ["node", ctx.cli, ...args];
const hook = (name, ...args) => (ctx) => ["sh", join(ctx.plugin, "hooks", name), ...args];

/** Hook run under a parent process named `claude` (the capture hook looks for it). */
const underClaude = (name, mode) => (ctx) => [ctx.claudeSh, "-c", `sh "$0" ${mode}; exit $?`, join(ctx.plugin, "hooks", name)];

function cliWorkloads() {
  return [
    { id: "node-floor", area: "cli-start", title: "node -e 0 (floor)", ledgers: ["-"], node: true, argv: () => ["node", "-e", "0"] },
    { id: "cli-version", area: "cli-start", title: "tidegap --version", ledgers: ["-"], node: true, argv: cli("--version") },
    { id: "cli-status", area: "cli-start", title: "tidegap status", ledgers: ALL, node: true, okExit: [0, 1], argv: cli("status") },
    { id: "queue-list", area: "output", title: "tidegap queue list", ledgers: ALL, node: true, argv: cli("queue", "list") },
    { id: "queue-list-json", area: "output", title: "tidegap queue list --json", ledgers: ALL, node: true, argv: cli("queue", "list", "--json") },
    { id: "queue-show", area: "cli-start", title: "tidegap queue show <id>", ledgers: SEEDED, node: true, argv: cli("queue", "show", "perf-000003", "--no-mark-read") },
    { id: "cli-plan", area: "cli-start", title: "tidegap plan --by 24h", ledgers: ["-"], node: true, argv: cli("plan", "--by", "24h") },
    { id: "cli-grid", area: "cli-start", title: "tidegap grid", ledgers: ["-"], node: true, argv: cli("grid") },
    { id: "cli-usage", area: "cli-start", title: "tidegap usage", ledgers: ["-"], node: true, okExit: [0, 1], argv: cli("usage") },
    {
      id: "hook-unread",
      area: "cli-start",
      title: "queue list --unread --hook --hook-input - (session start)",
      ledgers: ALL,
      node: true,
      argv: cli("queue", "list", "--unread", "--hook", "--hook-input", "-"),
      stdin: () => sessionInput({ hook_event_name: "SessionStart", source: "startup" }),
    },
    {
      id: "hook-notices",
      area: "cli-start",
      title: "queue notices --hook --hook-input - (nothing pending)",
      ledgers: ALL,
      node: true,
      argv: cli("queue", "notices", "--hook", "--hook-input", "-"),
      stdin: () => sessionInput(),
    },
    {
      id: "wrapper",
      area: "cli-start",
      title: "plugin wrapper: scripts/tidegap queue list --status scheduled",
      ledgers: ["0"],
      node: false,
      argv: (ctx) => ["sh", join(ctx.plugin, "scripts", "tidegap"), "queue", "list", "--status", "scheduled"],
    },
  ];
}

function hookWorkloads() {
  const guard = (id, title, command, mode) => ({ id, area: "hooks", title, ledgers: ["-"], node: false, argv: hook("cron-guard.sh"), stdin: () => bashInput(command, mode) });
  return [
    guard("cron-guard-167b", "cron-guard.sh, 167-byte command", CMD_167),
    guard("cron-guard-5kb", "cron-guard.sh, 5.5 KB command", CMD_5K),
    guard("cron-guard-200kb-heredoc", "cron-guard.sh, 200 KB heredoc", CMD_200K_HEREDOC),
    guard("cron-guard-200kb", "cron-guard.sh, 200 KB plain command", CMD_200K_PLAIN),
    guard("cron-guard-ask", "cron-guard.sh, a crontab edit (asks)", CMD_ASK),
    guard("cron-guard-bypass-167b", "cron-guard.sh, bypass mode, 167 B", CMD_167, "bypassPermissions"),
    guard("cron-guard-bypass-200kb", "cron-guard.sh, bypass mode, 200 KB", CMD_200K_PLAIN, "bypassPermissions"),
    { id: "prompt-hint-plain", area: "hooks", title: "prompt-hint.sh, ordinary prompt", ledgers: ["-"], node: false, argv: hook("prompt-hint.sh"), stdin: () => sessionInput({ prompt: "Fix the failing test in the settings page and rerun the suite." }) },
    { id: "prompt-hint-5kb", area: "hooks", title: "prompt-hint.sh, 5 KB prompt", ledgers: ["-"], node: false, argv: hook("prompt-hint.sh"), stdin: () => sessionInput({ prompt: repeatTo("Review the attached log and list the slow steps. ", 5000) }) },
    { id: "prompt-hint-match", area: "hooks", title: "prompt-hint.sh, recurring-work prompt", ledgers: ["-"], node: false, argv: hook("prompt-hint.sh"), stdin: () => sessionInput({ prompt: "Every night, summarize the new issues and post them to the channel." }) },
    { id: "session-notice-idle", area: "hooks", title: "session-notice.sh, no marker", ledgers: ["-"], node: false, argv: hook("session-notice.sh"), stdin: () => sessionInput({ prompt: "next step" }) },
    noticeActive(),
    { id: "session-wake-idle", area: "hooks", title: "session-wake.sh, no marker", ledgers: ["-"], node: false, argv: hook("session-wake.sh"), stdin: () => sessionInput({ hook_event_name: "Stop" }) },
    { id: "session-start-startup", area: "hooks", title: "session-start.sh, new session", ledgers: ["1k"], node: false, argv: hook("session-start.sh"), stdin: () => sessionInput({ hook_event_name: "SessionStart", source: "startup" }) },
    { id: "session-start-resume", area: "hooks", title: "session-start.sh, resume", ledgers: ["1k"], node: false, argv: hook("session-start.sh"), stdin: () => sessionInput({ hook_event_name: "SessionStart", source: "resume" }) },
    captureStart(0),
    captureStart(30),
    { id: "session-capture-end", area: "hooks", title: "session-capture.sh end", ledgers: ["-"], node: false, argv: underClaude("session-capture.sh", "end"), stdin: () => sessionInput({ hook_event_name: "SessionEnd" }) },
    waiter(),
  ];
}

/** session-notice.sh with a marker and two finished tasks of this session: the active case, reset before each run. */
function noticeActive() {
  return {
    id: "session-notice-active",
    area: "hooks",
    title: "session-notice.sh, 2 notices pending",
    ledgers: ["-"],
    node: false,
    home: "notice",
    argv: hook("session-notice.sh"),
    stdin: () => sessionInput({ prompt: "next step" }),
    setup(ctx, home) {
      const tpl = join(home.home, "notice-template.db");
      copyLedger(ctx.ledgerFile("0"), tpl);
      const db = new DatabaseSync(tpl);
      try {
        const now = Date.now();
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('session_notices_since', ?)").run(new Date(now - 3_600_000).toISOString());
        const body = JSON.stringify({ type: "provider_call", provider: "claude-code", model: "default", prompt: "Summarize the build log.", origin: { agent: "claude-code", via: "hook" } });
        for (const n of [1, 2]) {
          db.prepare(
            "INSERT INTO tasks (task_id, status, enqueued_at, scheduled_for, completed_at, region, result_json, body_json, title, origin_host, origin_session_id, deadline) VALUES (?, 'completed', ?, ?, ?, 'US-MIDA-PJM', ?, ?, ?, 'cli', ?, ?)",
          ).run(`perf-notice-${n}`, new Date(now - 600_000).toISOString(), new Date(now - 300_000).toISOString(), new Date(now - 60_000 * n).toISOString(), JSON.stringify({ text: "done" }), body, `perf notice ${n}`, SESSION, new Date(now + 3_600_000).toISOString());
        }
      } finally {
        db.close();
      }
      return { tpl };
    },
    beforeRun(ctx, home, _ledger, state) {
      copyLedger(state.tpl, join(home.home, ".tidegap", "queue.db"));
      const dir = join(home.home, ".tidegap", "sessions", "notices");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, SESSION), "");
    },
  };
}

/** session-capture.sh start with `live` capture files of running processes. */
function captureStart(live) {
  return {
    id: `session-capture-start-${live}`,
    area: "hooks",
    title: `session-capture.sh start, ${live} live capture files`,
    ledgers: ["-"],
    node: false,
    home: `capture-${live}`,
    argv: underClaude("session-capture.sh", "start"),
    stdin: () => sessionInput({ hook_event_name: "SessionStart", source: "startup" }),
    setup(ctx, home) {
      const dir = join(home.home, ".tidegap", "sessions");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const sleepers = Array.from({ length: live }, () => spawn("/bin/sleep", ["600"], { stdio: "ignore" }));
      const off = ctx.onAbort(() => sleepers.forEach((p) => p.kill("SIGKILL")));
      for (const p of sleepers) writeFileSync(join(dir, `claude-${p.pid}.json`), `{"v":1,"pid":${p.pid},"session_id":"perf-${p.pid}"}\n`);
      return { dir, sleepers, off, keep: new Set(sleepers.map((p) => `claude-${p.pid}.json`)) };
    },
    beforeRun(_ctx, _home, _ledger, state) {
      // The hook writes a file for its own `claude` parent, which is gone after the run.
      for (const f of readdirSync(state.dir)) if (f.startsWith("claude-") && !state.keep.has(f)) rmSync(join(state.dir, f), { force: true });
    },
    teardown(_ctx, _home, _ledger, state) {
      for (const p of state.sleepers) p.kill("SIGKILL");
      state.off();
    },
  };
}

/**
 * The Stop hook's waiter with a pending wake, under a process named `claude`,
 * the hook pid set. It is held 27.5 s, between two 5 s polls, so the count of
 * `ps` calls does not depend on which side of the end a poll lands.
 */
function waiter() {
  const HOLD_MS = 27_500;
  return {
    id: "waiter",
    area: "hooks",
    title: "wake waiter, 27.5 s with a pending wake (TIDEGAP_HOOK_PID set)",
    ledgers: ["-"],
    node: true,
    home: "waiter",
    timedRuns: 1,
    setup(ctx, home) {
      const db = join(home.home, ".tidegap", "queue.db");
      const d = new DatabaseSync(db);
      try {
        const now = Date.now();
        d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('session_notices_since', ?)").run(new Date(now - 3_600_000).toISOString());
        const body = JSON.stringify({ type: "provider_call", provider: "claude-code", model: "default", prompt: "Summarize the build log.", origin: { agent: "claude-code", via: "hook" }, handoff: { wake: true } });
        d.prepare(
          "INSERT INTO tasks (task_id, status, enqueued_at, scheduled_for, region, body_json, title, origin_host, origin_session_id, deadline) VALUES ('perf-wake', 'scheduled', ?, ?, 'US-MIDA-PJM', ?, 'perf wake', 'cli', ?, ?)",
        ).run(new Date(now - 60_000).toISOString(), new Date(now + 3 * 3_600_000).toISOString(), body, SESSION, new Date(now + 4 * 3_600_000).toISOString());
      } finally {
        d.close();
      }
      const wakeDir = join(home.home, ".tidegap", "sessions", "wake");
      mkdirSync(wakeDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(wakeDir, SESSION), `${new Date().toISOString()}\n`, { mode: 0o600 });
      // For the timed run, `tidegap` runs under /usr/bin/time, which reports the
      // waiter's CPU with its reaped `ps` children when the waiter exits.
      const timedBin = join(home.home, ".perf-timed-bin");
      mkdirSync(timedBin, { recursive: true });
      const timeFile = join(home.home, ".perf-waiter-time.txt");
      const wrap = ctx.time ? `exec ${ctx.time.bin} ${ctx.time.args(timeFile).join(" ")} node "${ctx.cli}" "$@"` : `exec node "${ctx.cli}" "$@"`;
      writeFileSync(join(timedBin, "tidegap"), `#!/bin/sh\n${wrap}\n`, { mode: 0o755 });
      return { timedBin, timeFile };
    },
    async run(ctx, home, _ledger, { mode, env, shimLog }, state) {
      const out = join(home.home, `.perf-waiter-out-${mode}`);
      rmSync(out, { recursive: true, force: true });
      mkdirSync(out, { recursive: true });
      rmSync(state.timeFile, { force: true });
      const pidFile = join(home.home, ".tidegap", "sessions", "waiters", `${SESSION}.pid`);
      rmSync(pidFile, { force: true });
      const runEnv = mode === "time" ? { ...env, PATH: `${state.timedBin}:${env.PATH}` } : env;
      const claude = spawn(ctx.claudeNode, [ctx.sessionFixture, out, join(ctx.plugin, "hooks", "session-wake.sh")], { env: runEnv, cwd: home.home, stdio: ["pipe", "ignore", "ignore"] });
      claude.stdin.end(sessionInput({ hook_event_name: "Stop", stop_hook_active: false }));
      const notes = [];
      // The waiter ends when its hook shell is gone; an interrupt kills both.
      const pids = [];
      const off = ctx.onAbort(() => {
        claude.kill("SIGKILL");
        for (const pid of pids) process.kill(pid, "SIGKILL");
      });
      try {
        const waiterPid = await waitForPid(pidFile, 15_000);
        const hookPid = await waitForPid(join(out, "hook.pid"), 5_000);
        pids.push(...[hookPid, waiterPid].filter(Boolean));
        if (!waiterPid || !hookPid) return { metrics: {}, notes: [`the waiter did not start (waiter pid ${waiterPid}, hook pid ${hookPid})`] };
        await sleep(HOLD_MS);
        const metrics = {};
        if (mode === "count") Object.assign(metrics, ctx.programMetrics(shimLog));
        try {
          process.kill(hookPid, "SIGKILL");
        } catch {}
        const gone = await waitGone(waiterPid, 20_000);
        if (!gone) notes.push("the waiter outlived its hook shell by 20 s");
        if (mode === "time") {
          const t = await waitForFile(state.timeFile, 5_000);
          const usage = t ? ctx.time.parse(readFileSync(state.timeFile, "utf8")) : null;
          if (usage?.realMs) {
            metrics.cpuMs = usage.cpuMs;
            metrics.cpuMsPerMin = Math.round((usage.cpuMs / usage.realMs) * 60_000);
            metrics.rssMb = usage.rssMb;
            metrics.lifetimeMs = usage.realMs;
          } else notes.push("no CPU reading for the waiter (/usr/bin/time missing or no exit)");
        }
        return { metrics, notes };
      } finally {
        claude.kill("SIGKILL");
        off();
      }
    },
  };
}

function ledgerWorkloads() {
  return [
    {
      id: "tick-idle",
      area: "ledger",
      title: "tick --once, nothing due (20k: plus 50 jobs)",
      ledgers: ALL,
      node: true,
      argv: (ctx) => overrideArgv(process.env.TIDEGAP_PERF_TICK_CMD) ?? ["node", ctx.cli, "tick", "--once"],
      logBytes: true,
    },
    {
      id: "openclaw-sweep",
      area: "ledger",
      title: "OpenClaw runDispatchTick, one sweep (stub SDK)",
      ledgers: ALL,
      node: true,
      available: (ctx) => (existsSync(ctx.openclaw) ? undefined : "the OpenClaw plugin is not built (packages/openclaw-plugin/dist)"),
      argv: (ctx, home) => ["node", join(ctx.perfDir, "drivers", "openclaw-sweep.mjs"), ctx.openclaw, join(home.home, ".tidegap", "queue.db")],
      driverMetrics: true,
    },
    mcp(),
    pageServer(),
    channelsIdle(),
  ];
}

/** The MCP server over stdio: start, tools/list, and check_queue_status with no task id. */
function mcp() {
  return {
    id: "mcp",
    area: "output",
    title: "MCP server: start, tools/list, check_queue_status (no id)",
    ledgers: ALL,
    node: true,
    available: (ctx) => (existsSync(ctx.mcpServer) || process.env.TIDEGAP_PERF_MCP_CMD ? undefined : "the MCP server is not built"),
    async run(ctx, home, _ledger, { mode, env, shimLog }) {
      const argv = overrideArgv(process.env.TIDEGAP_PERF_MCP_CMD) ?? ["node", ctx.mcpServer];
      const t0 = performance.now();
      const child = spawn(argv[0], argv.slice(1), { env: { ...env, TIDEGAP_DB_PATH: join(home.home, ".tidegap", "queue.db") }, cwd: home.home, stdio: ["pipe", "pipe", "ignore"] });
      const off = ctx.onAbort(() => child.kill("SIGKILL"));
      const rpc = jsonRpc(child);
      try {
        await rpc.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tidegap-perf", version: "0.0.0" } });
        const startMs = performance.now() - t0;
        rpc.notify("notifications/initialized", {});
        const list = await rpc.call("tools/list", {});
        const s0 = performance.now();
        const status = await rpc.call("tools/call", { name: "check_queue_status", arguments: {} });
        const statusMs = performance.now() - s0;
        const text = (status.content ?? []).map((c) => c.text ?? "").join("\n");
        return {
          metrics: {
            startMs: round(startMs),
            statusMs: round(statusMs),
            rssMb: rssMb(child.pid),
            toolsListBytes: Buffer.byteLength(JSON.stringify(list)),
            checkQueueStatusBytes: Buffer.byteLength(text),
            ...(mode === "count" ? ctx.programMetrics(shimLog) : {}),
          },
          notes: [],
        };
      } finally {
        child.stdin.end();
        await Promise.race([new Promise((r) => child.once("exit", r)), sleep(2_000)]);
        child.kill("SIGKILL");
        off();
      }
    },
  };
}

/** The page server (report-only, wave 2): start, RSS, a snapshot after an external commit, the finished list and a detail. */
function pageServer() {
  return {
    id: "ui",
    area: "ui",
    title: "page server: start, RSS, snapshot after a commit, finished list, detail",
    ledgers: ALL,
    node: true,
    reportOnly: true,
    ciSkip: true,
    timedRuns: 1,
    async run(ctx, home, _ledger, { mode, env }) {
      if (mode === "count") return { metrics: {}, notes: [] };
      const port = ctx.nextPort();
      const argv = overrideArgv(process.env.TIDEGAP_PERF_UI_CMD) ?? ["node", ctx.cli, "ui", "--no-open", "--port", String(port)];
      const t0 = performance.now();
      const child = spawn(argv[0], argv.slice(1), { env, cwd: home.home, stdio: ["ignore", "pipe", "pipe"] });
      const off = ctx.onAbort(() => child.kill("SIGKILL"));
      let output = "";
      child.once("error", (e) => (output += e.message));
      child.stdout.on("data", (d) => (output += d));
      child.stderr.on("data", (d) => (output += d));
      try {
        let link;
        for (let i = 0; i < 300 && !link; i++) {
          link = /(http:\/\/127\.0\.0\.1:\d+)\/#token=([\w-]+)/.exec(output);
          if (!link) await sleep(50);
        }
        if (!link) return { metrics: {}, notes: [`the page server printed no link: ${output.trim().split("\n")[0] ?? ""}`] };
        const startMs = Math.round(performance.now() - t0);
        const [, base, token] = link;
        const get = async (path) => {
          const s = performance.now();
          const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
          const body = await res.text();
          return { ms: Math.round((performance.now() - s) * 10) / 10, bytes: Buffer.byteLength(body), body, status: res.status };
        };
        const rssStart = rssMb(child.pid);
        const list = await get("/api/tasks?status=completed,failed,cancelled&limit=1000");
        let detail = { ms: null };
        const firstId = /"(?:task_id|id)"\s*:\s*"([^"]+)"/.exec(list.body)?.[1];
        if (firstId) detail = await get(`/api/tasks/${encodeURIComponent(firstId)}`);
        const cpu0 = cpuMs(child.pid);
        const db = new DatabaseSync(join(home.home, ".tidegap", "queue.db"));
        try {
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('perf_probe', ?)").run(new Date().toISOString());
        } finally {
          db.close();
        }
        await sleep(4_000);
        const cpu1 = cpuMs(child.pid);
        return {
          metrics: {
            startMs,
            rssMb: rssStart,
            listMs: list.ms,
            listBytes: list.bytes,
            detailMs: detail.ms,
            snapshotCpuMs: cpu0 !== null && cpu1 !== null ? cpu1 - cpu0 : null,
          },
          notes: list.status === 200 ? [] : [`finished list answered ${list.status}`],
        };
      } finally {
        child.kill("SIGTERM");
        await Promise.race([new Promise((r) => child.once("exit", r)), sleep(2_000)]);
        child.kill("SIGKILL");
        off();
      }
    },
  };
}

/** The channels daemon idle for 60 s with a paired Telegram chat on the fake Telegram (report-only). */
function channelsIdle() {
  const CHAT = 1001;
  return {
    id: "channels-idle",
    area: "channels",
    title: "channels daemon idle 60 s, one paired Telegram chat (fake Telegram)",
    ledgers: ["-"],
    node: true,
    reportOnly: true,
    ciSkip: true,
    timedRuns: 1,
    home: "channels",
    async run(ctx, home, _ledger, { mode, env }) {
      if (mode === "count") return { metrics: {}, notes: [] };
      const port = ctx.nextPort();
      const tokenEnv = join(home.home, ".config", "tidegap", "env");
      mkdirSync(join(home.home, ".config", "tidegap"), { recursive: true });
      writeFileSync(tokenEnv, `TIDEGAP_TELEGRAM_BOT_TOKEN=${ctx.fakeTgToken}\n`, { mode: 0o600 });
      const runEnv = { ...env, TIDEGAP_TELEGRAM_API_BASE: `http://127.0.0.1:${port}` };
      const procs = [];
      const off = ctx.onAbort(() => procs.forEach((p) => p.kill("SIGKILL")));
      const start = (argv, e = runEnv) => {
        const p = spawn(argv[0], argv.slice(1), { env: e, cwd: home.home, stdio: ["ignore", "pipe", "pipe"] });
        p.output = "";
        p.once("error", (err) => (p.output += err.message));
        p.stdout.on("data", (d) => (p.output += d));
        p.stderr.on("data", (d) => (p.output += d));
        procs.push(p);
        return p;
      };
      try {
        const tg = start([ctx.node, ctx.fakeTelegram, String(port), ctx.fakeTgToken], env);
        const base = await waitText(tg, /http:\/\/\S+/, 10_000);
        if (!base) return { metrics: {}, notes: ["the fake Telegram did not start"] };
        spawnSync(ctx.node, [ctx.cli, "install", "--no-load"], { env: runEnv, cwd: home.home, encoding: "utf8", timeout: 60_000 });
        const pair = start(["node", ctx.cli, "channels", "add", "telegram", "--no-load"]);
        const code = await waitText(pair, /\/pair (\d{6})\b/, 15_000, 1);
        if (!code) return { metrics: {}, notes: ["pairing printed no code"] };
        await fetch(`${base}/_control/message`, { method: "POST", body: JSON.stringify({ chat_id: CHAT, text: `/pair ${code}` }) });
        await Promise.race([new Promise((r) => pair.once("exit", r)), sleep(20_000)]);
        const argv = overrideArgv(process.env.TIDEGAP_PERF_CHANNELS_CMD) ?? ["node", ctx.cli, "channels", "serve"];
        const daemon = start(argv);
        await sleep(3_000);
        const rssStart = rssMb(daemon.pid);
        const cpu0 = cpuMs(daemon.pid);
        await sleep(57_000);
        const cpu1 = cpuMs(daemon.pid);
        const rssIdle = rssMb(daemon.pid);
        return { metrics: { rssMbStart: rssStart, rssMbIdle: rssIdle, cpuMs: cpu0 !== null && cpu1 !== null ? cpu1 - cpu0 : null }, notes: ["CPU over seconds 3 to 60"] };
      } finally {
        for (const p of procs) p.kill("SIGKILL");
        off();
      }
    },
  };
}

function packageWorkloads() {
  const pack = (id, dir) => ({
    id: `pack-${id}`,
    area: "packages",
    title: `npm pack --dry-run, ${dir}`,
    ledgers: ["-"],
    node: false,
    timedRuns: 0,
    async run(ctx, home, _ledger, { mode, env }) {
      if (mode === "time") return { metrics: {}, notes: [] };
      const r = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: join(ctx.root, dir), env: { ...env, PATH: process.env.PATH ?? "" }, encoding: "utf8", maxBuffer: 64 << 20, timeout: 120_000 });
      let info;
      try {
        info = JSON.parse(r.stdout)[0];
      } catch {
        return { metrics: { tarballBytes: null, unpackedBytes: null, files: null }, notes: [`npm pack failed: ${(r.stderr || "").trim().split("\n").pop()}`] };
      }
      return { metrics: { tarballBytes: info.size, unpackedBytes: info.unpackedSize, files: info.entryCount }, notes: [] };
    },
  });
  return [
    pack("core", "packages/core-ts"),
    pack("cli", "packages/cli"),
    pack("mcp", "packages/mcp-server"),
    pack("openclaw", "packages/openclaw-plugin"),
    {
      id: "install-unpacked-cli",
      area: "packages",
      title: "npm install --omit=dev inside the unpacked @tidegap/cli tarball (the runtime folder shape)",
      ledgers: ["-"],
      node: false,
      timedRuns: 0,
      async run(ctx, home, _ledger, { mode, env }) {
        if (mode === "time") return { metrics: {}, notes: [] };
        return installUnpackedCli(ctx.root, join(home.home, "install-unpacked-cli"), { ...env, PATH: process.env.PATH ?? "" });
      },
    },
    {
      id: "install-scripts",
      area: "install",
      title: "dependencies with install scripts (core, cli, mcp: production tree)",
      ledgers: ["-"],
      node: false,
      timedRuns: 0,
      async run(ctx, _home, _ledger, { mode }) {
        if (mode === "time") return { metrics: {}, notes: [] };
        const found = new Map();
        for (const dir of ["packages/core-ts", "packages/cli", "packages/mcp-server"]) {
          for (const name of installScriptPackages(join(ctx.root, dir))) found.set(name, (found.get(name) ?? []).concat(dir.split("/")[1]));
        }
        return { metrics: { installScriptPackages: found.size }, notes: [...found].map(([n, from]) => `${n} (from ${from.join(", ")})`) };
      },
    },
    {
      id: "plugin-text",
      area: "plugin-text",
      title: "always-loaded plugin text (command description and argument-hint, skill description)",
      ledgers: ["-"],
      node: false,
      timedRuns: 0,
      async run(ctx, _home, _ledger, { mode }) {
        if (mode === "time") return { metrics: {}, notes: [] };
        return { metrics: { bytes: alwaysLoadedBytes(ctx.plugin) }, notes: [] };
      },
    },
    {
      id: "python-import",
      area: "python",
      title: "python -c 'import tidegap'",
      ledgers: ["-"],
      node: false,
      reportOnly: true,
      ciSkip: true,
      available: (ctx) => (ctx.python ? undefined : "no core-py venv (packages/core-py/.venv) and no TIDEGAP_PERF_PYTHON"),
      argv: (ctx) => [ctx.python, "-c", "import tidegap"],
    },
  ];
}

/** Every workload, in run order. */
export function allWorkloads() {
  return [...cliWorkloads(), ...hookWorkloads(), ...ledgerWorkloads(), ...packageWorkloads()];
}

/** Bytes of the frontmatter `description` and `argument-hint` values of the plugin commands and the skill. */
export function alwaysLoadedBytes(pluginDir) {
  const files = readdirSync(join(pluginDir, "commands"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => join(pluginDir, "commands", f));
  for (const d of readdirSync(join(pluginDir, "skills"))) {
    const p = join(pluginDir, "skills", d, "SKILL.md");
    if (existsSync(p)) files.push(p);
  }
  let bytes = 0;
  for (const f of files.sort()) {
    const front = /^---\n([\s\S]*?)\n---/.exec(readFileSync(f, "utf8"))?.[1] ?? "";
    for (const m of front.matchAll(/^(description|argument-hint):[ \t]*(.*(?:\n[ \t]+.*)*)/gm)) bytes += Buffer.byteLength(m[2].trim());
  }
  return bytes;
}

/**
 * Packs the core and the CLI with pnpm (as the release does), unpacks the
 * CLI and runs `npm install --omit=dev` inside it with the core tarball, so
 * third-party packages come from the registry and ours from this checkout.
 * Names the packages reached from it through `dependencies` and
 * `peerDependencies`, never `optionalDependencies`: the core's optional
 * better-sqlite3 tree stays only where its native build succeeds, so it
 * depends on the machine (`--ignore-scripts` leaves it unbuilt). The names
 * are the budgeted metric; files and bytes are reported only, since the CLI
 * and core tarball budgets already cover what this checkout ships.
 */
export function installUnpackedCli(root, dir, env) {
  const failed = (note) => ({ metrics: { installPackageNames: null, installPackages: null, installFiles: null, installBytes: null }, notes: [note] });
  const packs = join(dir, "packs");
  mkdirSync(packs, { recursive: true });
  const tgz = {};
  for (const [id, pkgDir] of [["core", "packages/core-ts"], ["cli", "packages/cli"]]) {
    const r = spawnSync("pnpm", ["pack", "--pack-destination", packs], { cwd: join(root, pkgDir), env, encoding: "utf8", timeout: 120_000 });
    if (r.status !== 0) return failed(`pnpm pack ${pkgDir} failed: ${(r.stderr || "").trim().split("\n").pop()}`);
    tgz[id] = join(packs, readdirSync(packs).find((f) => f.startsWith(`tidegap-${id}-`) && f.endsWith(".tgz")));
  }
  spawnSync("tar", ["-xzf", tgz.cli, "-C", dir], { encoding: "utf8" });
  const pkg = join(dir, "package");
  const r = spawnSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts", "--no-save", tgz.core], { cwd: pkg, env, encoding: "utf8", timeout: 300_000 });
  if (r.status !== 0) return failed(`npm install failed: ${(r.stderr || "").trim().split("\n").pop()}`);
  let files = 0;
  let bytes = 0;
  const count = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) count(p);
      else if (e.isFile()) {
        files += 1;
        bytes += statSync(p).size;
      }
    }
  };
  const reached = new Map();
  const visit = (dir) => {
    count(dir);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
      const found = findDependency(dir, name);
      if (!found || !found.startsWith(`${pkg}/`) || reached.has(found)) continue;
      reached.set(found, name);
      visit(found);
    }
  };
  visit(pkg);
  const names = [...new Set(reached.values())].sort();
  return { metrics: { installPackageNames: names.join(", "), installPackages: names.length, installFiles: files, installBytes: bytes }, notes: [] };
}

/** Names of the packages in `pkgDir`'s production dependency tree that run an install step. */
export function installScriptPackages(pkgDir) {
  const out = new Set();
  const seen = new Set();
  const visit = (dir) => {
    let real;
    try {
      real = realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    const pkg = JSON.parse(readFileSync(join(real, "package.json"), "utf8"));
    const s = pkg.scripts ?? {};
    if (dir !== pkgDir && (s.install || s.preinstall || s.postinstall || existsSync(join(real, "binding.gyp")))) out.add(pkg.name);
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      const found = findDependency(real, dep);
      if (found) visit(found);
    }
  };
  visit(pkgDir);
  return [...out].sort();
}

function findDependency(fromDir, name) {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = join(dir, "..");
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** A tiny newline-delimited JSON-RPC client over a child's stdio. */
function jsonRpc(child) {
  let buf = "";
  let id = 0;
  const pending = new Map();
  // A server that cannot start or exits early fails every call at once.
  let dead;
  const failAll = (err) => {
    dead ??= err;
    for (const p of pending.values()) p.fail(dead);
    pending.clear();
  };
  child.once("error", failAll);
  child.once("exit", (code, signal) => failAll(new Error(`the server exited (${code ?? signal}) before it answered`)));
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      if (msg.error) p.fail(new Error(msg.error.message));
      else p.ok(msg.result);
    }
  });
  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  return {
    call: (method, params, ms = 60_000) =>
      new Promise((ok, fail) => {
        if (dead) return fail(dead);
        const n = ++id;
        const timer = setTimeout(() => fail(new Error(`${method}: no answer in ${ms} ms`)), ms);
        pending.set(n, { ok: (v) => (clearTimeout(timer), ok(v)), fail: (e) => (clearTimeout(timer), fail(e)) });
        send({ jsonrpc: "2.0", id: n, method, params });
      }),
    notify: (method, params) => send({ jsonrpc: "2.0", method, params }),
  };
}

/** Resident set size of `pid` in MB from `ps`, or null. */
export function rssMb(pid) {
  const r = spawnSync("/bin/ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
  const kb = Number(r.stdout?.trim());
  return r.status === 0 && Number.isFinite(kb) && kb > 0 ? Math.round(kb / 102.4) / 10 : null;
}

/** CPU time of `pid` (user + sys) in ms from `ps -o time=`, or null. */
export function cpuMs(pid) {
  const r = spawnSync("/bin/ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" });
  const t = r.stdout?.trim();
  if (r.status !== 0 || !t) return null;
  // [[dd-]hh:]mm:ss[.ff]
  const [days, rest] = t.includes("-") ? t.split("-") : ["0", t];
  const parts = rest.split(":").map(Number);
  let s = 0;
  for (const p of parts) s = s * 60 + p;
  return Math.round((Number(days) * 86_400 + s) * 1000);
}

async function waitForPid(path, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (existsSync(path)) {
      const m = /^(\d+)\n?$/.exec(readFileSync(path, "utf8"));
      if (m) return Number(m[1]);
    }
    await sleep(50);
  }
  return 0;
}

async function waitForFile(path, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (existsSync(path) && readFileSync(path, "utf8").trim()) return true;
    await sleep(50);
  }
  return false;
}

async function waitGone(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(100);
  }
  return false;
}

async function waitText(proc, re, ms, group = 0) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const m = re.exec(proc.output);
    if (m) return m[group];
    await sleep(50);
  }
  return undefined;
}
