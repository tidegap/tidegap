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
//                            or "time" (probes off). A resident process is
//                            sampled with SIGUSR2 (sampleTrace) at the start
//                            and the end of a window.
//   node                     true when the measured program is Node, so the
//                            Node-only metrics are expected
//   sampled                  a resident workload that reports its own sampled
//                            windows, not the whole-life trace totals
//   reportOnly               measured and printed, never budgeted
//   ciSkip                   left out of `--check` unless named by `--only`
//   network                  reaches the npm registry; `--offline` skips it
//   available(ctx)           a reason string when it cannot run here
//
// The tick, page server and channels daemon command lines can be replaced
// (TIDEGAP_PERF_TICK_CMD, TIDEGAP_PERF_UI_CMD, TIDEGAP_PERF_CHANNELS_CMD,
// and TIDEGAP_PERF_MCP_CMD for the MCP server), so a daemon written in
// another language is measured by the same workloads and budgets.

import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { openEvents, getRaw, startPageServer, staticPaths, stopProcess } from "./drivers/ui-client.mjs";
import { median, round } from "./report.mjs";
import { copyLedger, PANE_JOB, PANE_JOB_BIG, seedPaneJob } from "./seed.mjs";
import { clockEnv, SHOT_NOW } from "../ui-states/clock.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

/** A synthetic Claude Code session id (the repo's fixture id). */
export const SESSION = "11111111-2222-4333-8444-555555555555";
const ALL = ["0", "1k", "20k"];
/** The waiter's poll interval (WAITER_POLL_MS in packages/cli/src/handoff/waiter.ts). */
const WAITER_POLL_MS = 5_000;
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

/**
 * A plugin script run with the CLI installed as `npm install -g` leaves it:
 * `tidegap` first on PATH as a link to `dist/index.js`, run by `node` from
 * PATH. The link is not a counting shim, so the node it starts is what counts.
 */
const installed = (argvOf) => (ctx, home, ...rest) => {
  const npmBin = join(home.home, ".perf-npm-bin");
  const link = join(npmBin, "tidegap");
  if (!existsSync(link)) {
    mkdirSync(npmBin, { recursive: true });
    symlinkSync(ctx.cli, link);
  }
  const [, ...args] = argvOf(ctx, home, ...rest);
  return ["sh", "-c", 'PATH="$0:$PATH"; export PATH; exec /bin/sh "$@"', npmBin, ...args];
};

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
      argv: installed((ctx) => ["sh", join(ctx.plugin, "scripts", "tidegap"), "queue", "list", "--status", "scheduled"]),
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
    { id: "session-start-startup", area: "hooks", title: "session-start.sh, new session", ledgers: ["1k"], node: false, argv: installed(hook("session-start.sh")), stdin: () => sessionInput({ hook_event_name: "SessionStart", source: "startup" }) },
    { id: "session-start-resume", area: "hooks", title: "session-start.sh, resume", ledgers: ["1k"], node: false, argv: installed(hook("session-start.sh")), stdin: () => sessionInput({ hook_event_name: "SessionStart", source: "resume" }) },
    captureStart(0),
    captureStart(30),
    { id: "session-capture-end", area: "hooks", title: "session-capture.sh end", ledgers: ["-"], node: false, argv: underClaude("session-capture.sh", "end"), stdin: () => sessionInput({ hook_event_name: "SessionEnd" }) },
    waiter(),
    waiterCommits(),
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
      rmSync(state.timeFile, { force: true });
      const runEnv = mode === "time" ? { ...env, PATH: `${state.timedBin}:${env.PATH}` } : env;
      const w = await startWaiter(ctx, home, runEnv, mode);
      const notes = [];
      try {
        if (w.error) return { metrics: {}, notes: [w.error] };
        const { waiterPid, hookPid } = w;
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
        w.stop();
      }
    },
  };
}

/**
 * The Stop hook under a process named `claude` with a pending wake: resolves
 * with the waiter's and the hook shell's pids, or `error`. `stop()` ends the
 * fake session; the waiter ends when its hook shell is gone, and an
 * interrupt kills both.
 */
async function startWaiter(ctx, home, env, tag) {
  const out = join(home.home, `.perf-waiter-out-${tag}`);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const pidFile = join(home.home, ".tidegap", "sessions", "waiters", `${SESSION}.pid`);
  rmSync(pidFile, { force: true });
  const claude = spawn(ctx.claudeNode, [ctx.sessionFixture, out, join(ctx.plugin, "hooks", "session-wake.sh")], { env, cwd: home.home, stdio: ["pipe", "ignore", "ignore"] });
  claude.stdin.end(sessionInput({ hook_event_name: "Stop", stop_hook_active: false }));
  const pids = [];
  const off = ctx.onAbort(() => {
    claude.kill("SIGKILL");
    for (const pid of pids) process.kill(pid, "SIGKILL");
  });
  const stop = () => {
    claude.kill("SIGKILL");
    off();
  };
  const waiterPid = await waitForPid(pidFile, 15_000);
  const hookPid = await waitForPid(join(out, "hook.pid"), 5_000);
  pids.push(...[hookPid, waiterPid].filter(Boolean));
  const error = !waiterPid || !hookPid ? `the waiter did not start (waiter pid ${waiterPid}, hook pid ${hookPid})` : undefined;
  return { waiterPid, hookPid, error, stop };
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
    tickIdleChannel(),
    mcp(),
    mcpSchedule(),
    pageServer(),
    ...uiWorkloads(),
    channelsIdle(),
  ];
}

/** The MCP server over stdio: start, tools/list, and check_queue_status with no task id. */
function mcp() {
  return {
    id: "mcp",
    area: "mcp",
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
      const server = await startPageServer(ctx, home, env, await ctx.nextPort());
      const off = ctx.onAbort(() => server.child.kill("SIGKILL"));
      try {
        if (server.error) return { metrics: {}, notes: [server.error] };
        const { child, base, token } = server;
        const get = async (path) => {
          const r = await getRaw(base, path, token);
          return { ...r, body: r.body.toString("utf8") };
        };
        const rssStart = rssMb(child.pid);
        const list = await get("/api/tasks?status=completed,failed,cancelled&limit=1000");
        let detail = { ms: null };
        const firstId = /"(?:task_id|id)"\s*:\s*"([^"]+)"/.exec(list.body)?.[1];
        if (firstId) detail = await get(`/api/tasks/${encodeURIComponent(firstId)}`);
        const cpu0 = cpuMs(child.pid);
        commitTo(join(home.home, ".tidegap", "queue.db"), "meta", 0);
        await sleep(4_000);
        const cpu1 = cpuMs(child.pid);
        return {
          metrics: {
            startMs: server.startMs,
            rssMb: rssStart,
            listMs: list.ms,
            listBytes: list.bytes,
            detailMs: detail.ms,
            snapshotCpuMs: cpu0 !== null && cpu1 !== null ? cpu1 - cpu0 : null,
          },
          notes: list.status === 200 ? [] : [`finished list answered ${list.status}`],
        };
      } finally {
        await stopProcess(server.child);
        off();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Resident processes (KTD1 of the wave 2 plan). A daemon is counted without
// stopping it: the workload asks it for a trace line with SIGUSR2 at the
// start and at the end of a window and reports the difference. A process
// that has written no trace line is never signalled (SIGUSR2 ends a program
// that does not handle it), so its counts stay n/a.

/** Every trace line of `pid` in `trace`, oldest first. */
function traceLines(trace, pid) {
  if (!trace || !existsSync(trace)) return [];
  const out = [];
  for (const line of readFileSync(trace, "utf8").split("\n")) {
    if (!line.includes(`"pid":${pid},`)) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.pid === pid) out.push(rec);
    } catch {
      // a torn line
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** A fresh trace line of `pid` (its running totals now), or undefined when it writes none. */
export async function sampleTrace(trace, pid, ms = 5_000) {
  const prior = traceLines(trace, pid).pop();
  if (!prior) return undefined;
  try {
    process.kill(pid, "SIGUSR2");
  } catch {
    return undefined;
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await sleep(25);
    const last = traceLines(trace, pid).pop();
    if (last && last.seq > prior.seq) return last;
  }
  return undefined;
}

/** Waits until `pid` has written its first trace line; false when it writes none in `ms`. */
async function traced(trace, pid, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (traceLines(trace, pid).length) return true;
    await sleep(50);
  }
  return false;
}

const isPoll = (text) => /\bdata_version\b/i.test(text);
const isTaskSql = (text) => !isPoll(text) && /\b(?:tasks|task_events|jobs)\b/i.test(text);
const sqlSum = (rec, pick, i) => Object.entries(i === undefined ? (rec.sql ?? {}) : (rec.sqlRows ?? {})).reduce((n, [text, x]) => (pick(text) ? n + (i === undefined ? x : x[i]) : n), 0);
/** `PRAGMA data_version` executions so far: a watcher's polls. */
const pollCount = (rec) => sqlSum(rec, isPoll);

/**
 * The counters between samples `a` and `b`, with every `PRAGMA data_version`
 * poll left out: a watcher polls on a timer, so the number of polls depends
 * on the window, not on the commits. `taskStatements`: statements naming
 * `tasks`, `task_events` or `jobs`. Every value null when a sample is missing.
 */
export function traceDiff(a, b) {
  const keys = ["statements", "taskStatements", "rows", "rowBytes", "prepares", "commits", "fileReads", "childProcesses", "fetches", "polls"];
  if (!a || !b) return Object.fromEntries(keys.map((k) => [k, null]));
  const d = (k) => (b[k] ?? 0) - (a[k] ?? 0);
  const dSql = (pick, i) => sqlSum(b, pick, i) - sqlSum(a, pick, i);
  return {
    statements: d("statements") - dSql(isPoll),
    taskStatements: dSql(isTaskSql),
    rows: d("rows") - dSql(isPoll, 0),
    rowBytes: d("rowBytes") - dSql(isPoll, 1),
    prepares: d("prepares"),
    commits: d("commits"),
    fileReads: d("fileReads"),
    childProcesses: d("childProcesses"),
    fetches: d("fetches"),
    polls: dSql(isPoll),
  };
}

/** `traceDiff` divided by `n` (per commit, per request), with a prefix: `{ <prefix>Statements, … }`. */
function per(diff, n, prefix, keys = ["statements", "taskStatements", "rows", "rowBytes"]) {
  return Object.fromEntries(keys.map((k) => [`${prefix}${k[0].toUpperCase()}${k.slice(1)}`, diff[k] === null ? null : round(diff[k] / n)]));
}

/** A commit by another connection: a meta-only write, or one new finished task. */
function commitTo(dbPath, kind, n) {
  const db = new DatabaseSync(dbPath, { timeout: 10_000 });
  try {
    const now = new Date();
    if (kind === "meta") db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('perf_probe', ?)").run(`${n} ${now.toISOString()}`);
    else {
      const body = JSON.stringify({ type: "provider_call", provider: "claude-code", model: "default", prompt: "Summarize the build log.", origin: { agent: "claude-code", via: "hook" } });
      const at = (ms) => new Date(now.getTime() + ms).toISOString();
      db.prepare(
        "INSERT INTO tasks (task_id, status, enqueued_at, scheduled_for, completed_at, region, result_json, body_json, title, origin_host, deadline) VALUES (?, 'completed', ?, ?, ?, 'US-MIDA-PJM', ?, ?, ?, 'cli', ?)",
      ).run(`perf-commit-${n}`, at(-120_000), at(-60_000), now.toISOString(), JSON.stringify({ text: "done" }), body, `perf commit ${n}`, at(3_600_000));
    }
  } finally {
    db.close();
  }
}

/**
 * `n` commits of `kind` by another connection, each followed by a wait for
 * the watcher's next `data_version` poll (or `pollMs` + 1 s when it does not
 * poll), so every commit is seen on its own. Returns the counters of the
 * window and how many commits a poll saw.
 */
async function commitWindow({ trace, pid, dbPath, kind, n, pollMs, first }) {
  const a = await sampleTrace(trace, pid);
  let seen = 0;
  for (let i = 0; i < n; i++) {
    commitTo(dbPath, kind, first + i);
    const after = await sampleTrace(trace, pid);
    const end = Date.now() + pollMs + 1_000;
    let saw = false;
    while (after && !saw && Date.now() < end) {
      await sleep(100);
      const s = await sampleTrace(trace, pid);
      saw = !!s && pollCount(s) > pollCount(after);
    }
    if (saw) seen += 1;
    else if (!after) await sleep(pollMs + 500);
  }
  const b = await sampleTrace(trace, pid);
  return { diff: traceDiff(a, b), seen };
}

/** Physical footprint of `pid` in MB (macOS `footprint`), or null elsewhere. */
export function footprintMb(pid) {
  if (process.platform !== "darwin") return null;
  const r = spawnSync("/usr/bin/footprint", ["-p", String(pid)], { encoding: "utf8", timeout: 20_000 });
  const m = /Footprint:\s+([\d.]+)\s*(KB|MB|GB)/.exec(r.stdout ?? "");
  if (!m) return null;
  const mb = Number(m[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[m[2]];
  return round(mb);
}

/** RSS and footprint at `marks` seconds after `t0` (ms, performance.now()), as `{ rssMb<n>s, footprintMb<n>s }`. */
async function memoryMarks(pid, t0, marks) {
  const out = {};
  for (const s of marks) {
    const wait = t0 + s * 1000 - performance.now();
    if (wait > 0) await sleep(wait);
    out[`rssMb${s}s`] = rssMb(pid);
    out[`footprintMb${s}s`] = footprintMb(pid);
  }
  return out;
}

const UI_POLL_MS = 2_000;
const COMMITS = 3;

/**
 * The page server per external commit (meta only, a new task) without and
 * with one SSE client, and what its start reads.
 */
function uiCommit() {
  return {
    id: "ui-commit",
    sampled: true,
    area: "ui",
    title: "page server: start, then 3 meta-only and 3 task commits by another process, without and with an SSE client",
    ledgers: ALL,
    node: true,
    timedRuns: 1,
    async run(ctx, home, _ledger, { mode, env }) {
      const dbPath = join(home.home, ".tidegap", "queue.db");
      const server = await startPageServer(ctx, home, env, await ctx.nextPort());
      const off = ctx.onAbort(() => server.child.kill("SIGKILL"));
      try {
        if (server.error) return { metrics: {}, notes: [server.error] };
        const pid = server.child.pid;
        if (mode === "time") {
          const t0 = performance.now() - server.startMs;
          const stream = await openEvents(server.base, server.token);
          const metrics = { startMs: server.startMs, ...(await memoryMarks(pid, t0, [3])) };
          const cpu0 = cpuMs(pid);
          for (let i = 0; i < COMMITS; i++) {
            commitTo(dbPath, "task", i);
            await sleep(UI_POLL_MS + 500);
          }
          const cpu1 = cpuMs(pid);
          metrics.commitCpuMs = cpu0 !== null && cpu1 !== null ? round((cpu1 - cpu0) / COMMITS) : null;
          Object.assign(metrics, await memoryMarks(pid, t0, ctx.long ? [60, 180] : [60]));
          stream.close();
          return { metrics, notes: ["commitCpuMs: CPU per task commit with one client, from ps (10 ms steps)"] };
        }
        const trace = env.TIDEGAP_PERF_TRACE;
        const notes = [];
        if (!(await traced(trace, pid))) notes.push("the page server wrote no trace line: its counts are n/a");
        const start = await sampleTrace(trace, pid);
        const metrics = {
          modules: start?.modules ?? null,
          moduleBytes: start?.moduleBytes ?? null,
          startStatements: start ? start.statements - pollCount(start) : null,
          startRows: start ? start.rows - sqlSum(start, isPoll, 0) : null,
          startRowBytes: start ? start.rowBytes - sqlSum(start, isPoll, 1) : null,
        };
        let n = 0;
        const window = async (kind, prefix) => {
          const w = await commitWindow({ trace, pid, dbPath, kind, n: COMMITS, pollMs: UI_POLL_MS, first: n });
          n += COMMITS;
          Object.assign(metrics, per(w.diff, COMMITS, prefix));
          if (w.seen < COMMITS) notes.push(`${prefix}: a poll saw ${w.seen} of ${COMMITS} commits`);
        };
        await window("meta", "idleMeta");
        await window("task", "idleTask");
        const stream = await openEvents(server.base, server.token);
        await sleep(UI_POLL_MS + 500);
        let c0 = stream.count();
        await window("meta", "clientMeta");
        let c1 = stream.count();
        metrics.clientMetaEvents = round((c1.events - c0.events) / COMMITS);
        c0 = c1;
        await window("task", "clientTask");
        await sleep(300);
        c1 = stream.count();
        const events = c1.events - c0.events;
        metrics.clientTaskEvents = round(events / COMMITS);
        metrics.eventBytes = events ? round((c1.bytes - c0.bytes) / events) : 0;
        stream.close();
        notes.push("per commit; the data_version polls are left out (their number follows the window, not the commits)");
        return { metrics, notes };
      } finally {
        await stopProcess(server.child);
        off();
      }
    },
  };
}

/**
 * Moves every stored time of the ledger at `dbPath` by `deltaMs`: each text
 * column of every table whose whole value is a time in both cores' form.
 * The seeded ledger's times are relative to its seed's "now"; moved by the
 * seed's age, they are relative to a fixed instant.
 */
function shiftLedgerTimes(dbPath, deltaMs) {
  const db = new DatabaseSync(dbPath, { timeout: 10_000 });
  try {
    db.exec("BEGIN");
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
    for (const table of tables) {
      for (const { name, type } of db.prepare(`PRAGMA table_info("${table}")`).all()) {
        if (!/TEXT/i.test(type)) continue;
        db.prepare(
          `UPDATE "${table}" SET "${name}" = strftime('%Y-%m-%dT%H:%M:%fZ', "${name}", ?) WHERE "${name}" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'`,
        ).run(`${deltaMs / 1000} seconds`);
      }
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/**
 * One page-server request set, counted (count mode) or timed `reps` times
 * (time mode). `clock`: the server runs on this fixed instant (the shot
 * clock), the ledger's times moved to it, so an answer that depends on the
 * hour (days, hours, the forecast) is the same at any hour of the run.
 */
function uiRequests({ id, title, ledgers, requests, area = "ui", clock, prepare }) {
  return {
    id,
    area,
    sampled: true,
    title,
    ledgers,
    node: true,
    timedRuns: 3,
    async run(ctx, home, ledger, { mode, env }) {
      // Rows only this workload reads, added to its own fresh copy of the ledger.
      prepare?.(join(home.home, ".tidegap", "queue.db"), ctx.ledgerAnchor(ledger));
      if (clock !== undefined) {
        shiftLedgerTimes(join(home.home, ".tidegap", "queue.db"), clock - ctx.ledgerAnchor(ledger));
        env = { ...env, ...clockEnv(clock, env) };
      }
      const server = await startPageServer(ctx, home, env, await ctx.nextPort());
      const off = ctx.onAbort(() => server.child.kill("SIGKILL"));
      try {
        if (server.error) return { metrics: {}, notes: [server.error] };
        const pid = server.child.pid;
        const trace = env.TIDEGAP_PERF_TRACE;
        if (mode === "count" && !(await traced(trace, pid))) return { metrics: {}, notes: ["the page server wrote no trace line: its counts are n/a"] };
        const metrics = {};
        const notes = [];
        for (const req of requests(ctx, ledger, home)) {
          if (mode === "count") {
            const a = await sampleTrace(trace, pid);
            let bytes = 0;
            for (const path of await req.paths(server)) {
              const r = await getRaw(server.base, path, server.token, req.headers);
              if (r.status !== 200) notes.push(`${path} answered ${r.status}`);
              bytes += r.bytes;
            }
            const b = await sampleTrace(trace, pid);
            Object.assign(metrics, per(traceDiff(a, b), 1, req.name, ["statements", "rows", "rowBytes", "fileReads"]), { [`${req.name}Bytes`]: bytes });
          } else {
            const reps = 5;
            const ms = [];
            const cpu0 = cpuMs(pid);
            for (let i = 0; i < reps; i++) {
              const t0 = performance.now();
              for (const path of await req.paths(server)) await getRaw(server.base, path, server.token, req.headers);
              ms.push(performance.now() - t0);
            }
            const cpu1 = cpuMs(pid);
            metrics[`${req.name}Ms`] = round(median(ms));
            metrics[`${req.name}CpuMs`] = cpu0 !== null && cpu1 !== null ? round((cpu1 - cpu0) / reps) : null;
          }
        }
        return { metrics, notes };
      } finally {
        await stopProcess(server.child);
        off();
      }
    },
  };
}

/**
 * The task pane the new page opens first: the newest completed task, read
 * from the ledger file before the measured request (never through the page
 * server, so the lookup is not counted). None on an empty ledger.
 */
function newestCompleted(home) {
  return finishedAt(home, "completed", "newest");
}

/** The newest, middle or oldest finished task of one status (by its finish time). */
function finishedAt(home, status, which) {
  const db = new DatabaseSync(join(home.home, ".tidegap", "queue.db"), { readOnly: true, timeout: 10_000 });
  try {
    const order = which === "oldest" ? "ASC" : "DESC";
    const skip = which === "middle" ? Math.floor((db.prepare("SELECT count(*) AS n FROM tasks WHERE status = ?").get(status)?.n ?? 0) / 2) : 0;
    return db.prepare(`SELECT task_id FROM tasks WHERE status = ? ORDER BY completed_at ${order}, task_id ${order} LIMIT 1 OFFSET ?`).get(status, skip)?.task_id ?? null;
  } finally {
    db.close();
  }
}

/** The finished task the page's detail opens: the newest finished row of the refresh list. */
async function firstFinished(server) {
  const r = await getRaw(server.base, "/api/tasks?status=completed,failed,cancelled&limit=1", server.token);
  const id = /"(?:task_id|id)"\s*:\s*"([^"]+)"/.exec(r.body.toString("utf8"))?.[1];
  return id ? [`/api/tasks/${encodeURIComponent(id)}`] : [];
}

function uiWorkloads() {
  return [
    uiCommit(),
    uiRequests({
      id: "ui-app-poll",
      title: "page server: the Mac app's minute (summary with a cursor one hour before the seed, jobs)",
      ledgers: ALL,
      requests: (ctx, ledger) => [
        // The cursor is one hour before the seed's "now", so the rows it names do not move with the cache's age.
        { name: "summary", paths: async () => [`/api/summary?since=${encodeURIComponent(new Date(ctx.ledgerAnchor(ledger) - 3_600_000).toISOString())}`] },
        { name: "jobs", paths: async () => ["/api/jobs"] },
      ],
    }),
    uiRequests({
      id: "ui-page-refresh",
      title: "page server: the page's refresh (pending, finished limit 1000, status) and one task detail",
      ledgers: ALL,
      requests: () => [
        { name: "refresh", paths: async () => ["/api/tasks?status=queued,scheduled,submitted,running", "/api/tasks?status=completed,failed,cancelled&limit=1000", "/api/status"] },
        { name: "detail", paths: firstFinished },
      ],
    }),
    // The new page's view answers (redesign): each one's reads must not grow with the ledger past its bound.
    uiRequests({
      id: "ui-view-status",
      area: "ui-views",
      title: "page server: the status view (the background service is off in the harness, so the banner's counts are read)",
      ledgers: ALL,
      requests: () => [{ name: "status", paths: async () => ["/api/view/status?tz=UTC"] }],
    }),
    uiRequests({
      id: "ui-view-needs-you",
      area: "ui-views",
      title: "page server: the needs-you view (unread failures bounded to the newest 100, the count exact)",
      ledgers: ALL,
      requests: () => [{ name: "needsYou", paths: async () => ["/api/view/needs-you?tz=UTC"] }],
    }),
    uiRequests({
      id: "ui-view-agenda",
      area: "ui-views",
      title: "page server: the Agenda view on the shot clock (the due rows, one count per planned time of the other waiting rows, and only the rows it shows)",
      ledgers: ALL,
      clock: SHOT_NOW,
      requests: () => [{ name: "agenda", paths: async () => ["/api/view/agenda?tz=UTC"] }],
    }),
    uiRequests({
      id: "ui-view-journal",
      area: "ui-views",
      title: "page server: the Journal view on the shot clock, its newest page and a search (at most 1,000 rows, the finished rows in another time form, one count statement, the jobs, the ids of Mark all read)",
      ledgers: ALL,
      clock: SHOT_NOW,
      requests: () => [
        { name: "journal", paths: async () => ["/api/view/journal?tz=UTC"] },
        { name: "journalSearch", paths: async () => ["/api/view/journal?tz=UTC&q=perf%20task%2019"] },
      ],
    }),
    uiRequests({
      id: "ui-view-timeline",
      area: "ui-views",
      title: "page server: the Timeline view on the shot clock (the due rows, one count per planned time and per deadline of the waiting rows, and only the rows its list shows)",
      ledgers: ALL,
      clock: SHOT_NOW,
      requests: () => [{ name: "timeline", paths: async () => ["/api/view/timeline?tz=UTC"] }],
    }),
    uiRequests({
      id: "ui-view-task",
      area: "ui-views",
      title: "page server: the task pane view of the newest completed task on the shot clock (its row, its events, its job, and the readiness of a cold request)",
      ledgers: ALL,
      clock: SHOT_NOW,
      requests: (_ctx, _ledger, home) => {
        const id = newestCompleted(home);
        return [{ name: "task", paths: async () => (id ? [`/api/view/task/${encodeURIComponent(id)}?tz=UTC`] : []) }];
      },
    }),
    uiRequests({
      id: "ui-view-task-place",
      area: "ui-views",
      title: "page server: the task pane view opened from the Journal (`group=journal`) for the newest, middle and oldest completed task and the middle failed one under the Failed filter, on the shot clock (its place: at most 1,001 rows of its day and one count of that day)",
      ledgers: ALL,
      clock: SHOT_NOW,
      requests: (_ctx, _ledger, home) => {
        const path = (id, filter = "") => (id ? [`/api/view/task/${encodeURIComponent(id)}?tz=UTC&group=journal${filter}`] : []);
        const newest = finishedAt(home, "completed", "newest");
        const middle = finishedAt(home, "completed", "middle");
        const oldest = finishedAt(home, "completed", "oldest");
        const failed = finishedAt(home, "failed", "middle");
        return [
          { name: "placeNewest", paths: async () => path(newest) },
          { name: "placeMiddle", paths: async () => path(middle) },
          { name: "placeOldest", paths: async () => path(oldest) },
          { name: "placeFailed", paths: async () => path(failed, "&status=failed") },
        ];
      },
    }),
    uiRequests({
      id: "ui-view-jobs",
      area: "ui-views",
      title: "page server: the Jobs list on the shot clock (the jobs, their live runs in one read, and the last runs of the rows it shows), and /api/jobs?states=1 (the Mac menu's and the extension's states and lines)",
      ledgers: ALL,
      clock: SHOT_NOW,
      requests: () => [
        { name: "jobs", paths: async () => ["/api/view/jobs?tz=UTC"] },
        // Remove's counts are one read per job; the rest is read for every job at once.
        { name: "jobRoute", paths: async () => ["/api/jobs?states=1&tz=UTC"] },
      ],
    }),
    uiRequests({
      id: "ui-view-job",
      area: "ui-views",
      title: "page server: one job's pane on the shot clock, a job with 214 runs and 21 retries and one with 5,000 runs and 500 retries added to this workload's copy of each ledger (a page of 20 runs in index order, their retries, their count and grams in one statement)",
      ledgers: ALL,
      clock: SHOT_NOW,
      prepare: (db, anchor) => {
        seedPaneJob(db, { anchor });
        seedPaneJob(db, { anchor, runs: 5000, jobId: PANE_JOB_BIG });
      },
      requests: () => [
        { name: "job", paths: async () => [`/api/view/job/${PANE_JOB}?tz=UTC`] },
        { name: "jobBig", paths: async () => [`/api/view/job/${PANE_JOB_BIG}?tz=UTC`] },
      ],
    }),
    uiRequests({
      id: "ui-view-usage",
      area: "ui-views",
      title: "page server: the usage view (limit reads are off in the harness): it reads nothing of the ledger beyond the change counter",
      ledgers: ALL,
      requests: () => [{ name: "usage", paths: async () => ["/api/view/usage?tz=UTC"] }],
    }),
    uiRequests({
      id: "ui-static",
      title: "page server: one page open's static files with accept-encoding: gzip, twice",
      ledgers: ["0"],
      requests: (ctx) => [
        { name: "staticFirst", headers: { "accept-encoding": "gzip" }, paths: async () => staticPaths(ctx.cli) },
        { name: "static", headers: { "accept-encoding": "gzip" }, paths: async () => staticPaths(ctx.cli) },
      ],
    }),
  ];
}

/** Pairs a Telegram chat on the fake Telegram in `home` (KIND default events, clean_window among them). */
async function pairTelegram(ctx, home, env, base, start) {
  spawnSync(ctx.node, [ctx.cli, "install", "--no-load"], { env, cwd: home.home, encoding: "utf8", timeout: 60_000 });
  const pair = start(["node", ctx.cli, "channels", "add", "telegram", "--no-load"]);
  const code = await waitText(pair, /\/pair (\d{6})\b/, 15_000, 1);
  if (!code) return "pairing printed no code";
  await fetch(`${base}/_control/message`, { method: "POST", body: JSON.stringify({ chat_id: TG_CHAT, text: `/pair ${code}` }) });
  await Promise.race([new Promise((r) => pair.once("exit", r)), sleep(20_000)]);
  return undefined;
}

const TG_CHAT = 1001;

/** Starts processes with captured output; `stopAll` ends them. */
function processGroup(ctx, home, env) {
  const procs = [];
  const off = ctx.onAbort(() => procs.forEach((p) => p.kill("SIGKILL")));
  const start = (argv, e = env) => {
    const p = spawn(argv[0], argv.slice(1), { env: e, cwd: home.home, stdio: ["ignore", "pipe", "pipe"] });
    p.output = "";
    p.once("error", (err) => (p.output += err.message));
    p.stdout.on("data", (d) => (p.output += d));
    p.stderr.on("data", (d) => (p.output += d));
    procs.push(p);
    return p;
  };
  const stopAll = async () => {
    await Promise.all(procs.map((p) => stopProcess(p)));
    off();
  };
  return { start, stopAll };
}

/** The fake Telegram on a fresh port and the token file; `{ base, env }` or `{ error }`. */
async function fakeTelegram(ctx, home, env, group) {
  const port = await ctx.nextPort();
  mkdirSync(join(home.home, ".config", "tidegap"), { recursive: true });
  writeFileSync(join(home.home, ".config", "tidegap", "env"), `TIDEGAP_TELEGRAM_BOT_TOKEN=${ctx.fakeTgToken}\n`, { mode: 0o600 });
  const tg = group.start([ctx.node, ctx.fakeTelegram, String(port), ctx.fakeTgToken], env);
  const base = await waitText(tg, /http:\/\/\S+/, 10_000);
  if (!base) return { error: "the fake Telegram did not start" };
  return { base, env: { ...env, TIDEGAP_TELEGRAM_API_BASE: `http://127.0.0.1:${port}` } };
}

/**
 * The channels daemon with one paired Telegram chat on the fake Telegram:
 * the code it loads by 3 s (counted), then a 60 s window (600 s with
 * --long; skipped by --check, whose budgets name only the start).
 */
function channelsIdle() {
  return {
    id: "channels-idle",
    sampled: true,
    area: "channels",
    title: "channels daemon: code loaded at 3 s, then idle 60 s with one paired Telegram chat (fake Telegram)",
    ledgers: ["-"],
    node: true,
    timedRuns: 1,
    home: "channels",
    async run(ctx, home, _ledger, { mode, env }) {
      const group = processGroup(ctx, home, env);
      try {
        const tg = await fakeTelegram(ctx, home, env, group);
        if (tg.error) return { metrics: {}, notes: [tg.error] };
        const failed = await pairTelegram(ctx, home, tg.env, tg.base, (argv) => group.start(argv, tg.env));
        if (failed) return { metrics: {}, notes: [failed] };
        const argv = overrideArgv(process.env.TIDEGAP_PERF_CHANNELS_CMD) ?? ["node", ctx.cli, "channels", "serve"];
        const t0 = performance.now();
        const daemon = group.start(argv, tg.env);
        const windowS = ctx.long ? 600 : 60;
        if (mode === "time") {
          const metrics = await memoryMarks(daemon.pid, t0, [3]);
          const cpu0 = cpuMs(daemon.pid);
          Object.assign(metrics, await memoryMarks(daemon.pid, t0, [windowS]));
          const cpu1 = cpuMs(daemon.pid);
          metrics.cpuMs = cpu0 !== null && cpu1 !== null ? cpu1 - cpu0 : null;
          return { metrics, notes: [`cpuMs over seconds 3 to ${windowS}`] };
        }
        const trace = env.TIDEGAP_PERF_TRACE;
        const notes = [];
        await traced(trace, daemon.pid);
        const wait = t0 + 3_000 - performance.now();
        if (wait > 0) await sleep(wait);
        const start = await sampleTrace(trace, daemon.pid);
        if (!start) notes.push("the daemon wrote no trace line: its counts are n/a");
        const metrics = {
          modules: start?.modules ?? null,
          moduleBytes: start?.moduleBytes ?? null,
          statements: start?.statements ?? null,
          rows: start?.rows ?? null,
          ledgerOpens: start?.ledgerOpens ?? null,
          childProcesses: start?.childProcesses ?? null,
          fetches: start?.fetches ?? null,
        };
        if (!ctx.check) {
          await sleep(windowS * 1000 - 3_000);
          const end = await sampleTrace(trace, daemon.pid);
          const d = traceDiff(start, end);
          Object.assign(metrics, { windowStatements: d.statements, windowRows: d.rows, windowCommits: d.commits, windowChildProcesses: d.childProcesses, windowFetches: d.fetches, heapUsedMb: end?.heapUsedMb ?? null });
          notes.push(`window: seconds 3 to ${windowS}; its counts follow the long-poll timing, so they are reported, never budgeted`);
        }
        return { metrics, notes };
      } finally {
        await group.stopAll();
      }
    },
  };
}

/**
 * The second idle tick of a UTC day with a paired Telegram chat
 * (clean_window among its events) in the keyless region: what it prints and
 * sends, as the unit runs it (INVOCATION_ID set: stamped lines, the tick log's
 * shape on every platform). The first tick (untimed, in beforeRun) sends
 * whatever is due once.
 */
function tickIdleChannel() {
  return {
    id: "tick-idle-channel",
    area: "logs",
    title: "tick --once, second idle tick with a paired Telegram chat, keyless EIA region",
    ledgers: ["1k"],
    node: true,
    home: "tick-channel",
    logBytes: true,
    argv: (ctx) => overrideArgv(process.env.TIDEGAP_PERF_TICK_CMD) ?? ["node", ctx.cli, "tick", "--once"],
    async setup(ctx, home) {
      const group = processGroup(ctx, home, home.env);
      try {
        const tg = await fakeTelegram(ctx, home, home.env, group);
        if (tg.error) throw new Error(tg.error);
        Object.assign(home.env, { TIDEGAP_TELEGRAM_API_BASE: tg.env.TIDEGAP_TELEGRAM_API_BASE });
        const db = join(home.home, ".tidegap", "queue.db");
        copyLedger(ctx.ledgerFile("1k"), db);
        const failed = await pairTelegram(ctx, home, home.env, tg.base, (argv) => group.start(argv, home.env));
        if (failed) throw new Error(failed);
        // Both ticks run as the LaunchAgent or the systemd timer runs them, so their lines carry the stamps of the real tick log.
        home.env.INVOCATION_ID = "tidegap-perf";
        const tpl = join(home.home, "tick-channel-template.db");
        const src = new DatabaseSync(db);
        try {
          src.exec(`VACUUM INTO '${tpl.replace(/'/g, "''")}'`);
        } finally {
          src.close();
        }
        return { group, tpl, db };
      } catch (err) {
        // No state reaches teardown on a throw: stop the fake Telegram here, or it keeps the harness alive.
        await group.stopAll();
        throw err;
      }
    },
    async beforeRun(ctx, home, _ledger, state) {
      // Both ticks fall on one UTC day: the second tick of a new day prints the EIA line again (a false --check failure at 00:00 UTC).
      const toMidnight = 86_400_000 - (Date.now() % 86_400_000);
      if (toMidnight < 120_000) await sleep(toMidnight + 1_000);
      copyLedger(state.tpl, state.db);
      const argv = overrideArgv(process.env.TIDEGAP_PERF_TICK_CMD) ?? ["node", ctx.cli, "tick", "--once"];
      spawnSync(argv[0], argv.slice(1), { env: home.env, cwd: home.home, encoding: "utf8", timeout: 120_000 });
    },
    async teardown(_ctx, _home, _ledger, state) {
      await state?.group.stopAll();
    },
  };
}

/**
 * The wake waiter (as `waiter`) under 5 meta-only commits and 1 task commit
 * by another connection, after its first check: what each commit costs it.
 */
function waiterCommits() {
  const base = waiter();
  return {
    ...base,
    id: "waiter-commits",
    sampled: true,
    title: "wake waiter: 5 meta-only commits and 1 task commit by another connection, after the first check",
    home: "waiter-commits",
    timedRuns: 0,
    async run(ctx, home, _ledger, { mode, env, shimLog }) {
      if (mode === "time") return { metrics: {}, notes: [] };
      const w = await startWaiter(ctx, home, env, "commits");
      try {
        if (w.error) return { metrics: {}, notes: [w.error] };
        const { waiterPid, hookPid } = w;
        const trace = env.TIDEGAP_PERF_TRACE;
        if (!(await traced(trace, waiterPid))) return { metrics: {}, notes: ["the waiter wrote no trace line: its counts are n/a"] };
        // The first check runs at start; the window begins after the next poll.
        const s0 = await sampleTrace(trace, waiterPid);
        const end = Date.now() + WAITER_POLL_MS + 2_000;
        for (let s = s0; s && pollCount(s) <= pollCount(s0) && Date.now() < end; s = await sampleTrace(trace, waiterPid)) await sleep(200);
        const dbPath = join(home.home, ".tidegap", "queue.db");
        const notes = [];
        const metrics = {};
        const meta = await commitWindow({ trace, pid: waiterPid, dbPath, kind: "meta", n: 5, pollMs: WAITER_POLL_MS, first: 0 });
        Object.assign(metrics, per(meta.diff, 5, "metaCommit"));
        const task = await commitWindow({ trace, pid: waiterPid, dbPath, kind: "task", n: 1, pollMs: WAITER_POLL_MS, first: 5 });
        Object.assign(metrics, per(task.diff, 1, "taskCommit"));
        if (meta.seen < 5 || task.seen < 1) notes.push(`a poll saw ${meta.seen} of 5 meta and ${task.seen} of 1 task commits`);
        Object.assign(metrics, ctx.programMetrics(shimLog));
        notes.push("per commit; the data_version polls are left out (their number follows the window, not the commits)");
        try {
          process.kill(hookPid, "SIGKILL");
        } catch {}
        await waitGone(waiterPid, 20_000);
        return { metrics, notes };
      } finally {
        w.stop();
      }
    },
  };
}

/** The MCP server: one schedule_task reply (it carries the readiness line) and one cancel_all, on a copy of the ledger. */
function mcpSchedule() {
  return {
    id: "mcp-schedule",
    sampled: true,
    area: "mcp",
    title: "MCP server: one schedule_task (with its readiness line) and one cancel_all",
    ledgers: ALL,
    node: true,
    timedRuns: 3,
    available: (ctx) => (existsSync(ctx.mcpServer) || process.env.TIDEGAP_PERF_MCP_CMD ? undefined : "the MCP server is not built"),
    async run(ctx, home, _ledger, { mode, env }) {
      const argv = overrideArgv(process.env.TIDEGAP_PERF_MCP_CMD) ?? ["node", ctx.mcpServer];
      const child = spawn(argv[0], argv.slice(1), { env: { ...env, TIDEGAP_DB_PATH: join(home.home, ".tidegap", "queue.db") }, cwd: home.home, stdio: ["pipe", "pipe", "ignore"] });
      const off = ctx.onAbort(() => child.kill("SIGKILL"));
      const rpc = jsonRpc(child);
      const trace = env.TIDEGAP_PERF_TRACE;
      try {
        await rpc.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tidegap-perf", version: "0.0.0" } });
        rpc.notify("notifications/initialized", {});
        const metrics = {};
        const notes = [];
        const counted = mode === "count" && (await traced(trace, child.pid, 5_000));
        if (mode === "count" && !counted) notes.push("the MCP server wrote no trace line: its counts are n/a");
        const step = async (name, tool, args) => {
          const a = counted ? await sampleTrace(trace, child.pid) : undefined;
          const t0 = performance.now();
          const res = await rpc.call("tools/call", { name: tool, arguments: args });
          const ms = performance.now() - t0;
          if (res.isError) notes.push(`${tool}: ${(res.content ?? []).map((c) => c.text ?? "").join(" ").slice(0, 160)}`);
          if (mode === "time") metrics[`${name}Ms`] = round(ms);
          else Object.assign(metrics, per(traceDiff(a, counted ? await sampleTrace(trace, child.pid) : undefined), 1, name, ["statements", "rows", "rowBytes"]));
        };
        await step("schedule", "schedule_task", { prompt: "Summarize the build log.", region: "US-MIDA-PJM", provider: "claude-code", deadline: new Date(Date.now() + 48 * 3_600_000).toISOString() });
        await step("cancelAll", "cancel_all", {});
        return { metrics, notes };
      } finally {
        child.stdin.end();
        await Promise.race([new Promise((r) => child.once("exit", r)), sleep(2_000)]);
        child.kill("SIGKILL");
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
      network: true,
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
