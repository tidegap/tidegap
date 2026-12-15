// The status's Start it and the usage control in a real browser. With limit
// reads off (the stream's TIDEGAP_USAGE=off) the page draws no usage control.
// Start it and Connect Claude Code run against a page server of their own, in
// a HOME of its own with limit reads on and OAuth off, so no read reaches the
// Keychain: Start it starts a ticker on that server's ledger, and a second
// start is refused; Connect wraps that HOME's statusLine, and the stored
// command prints the old line and records the reading.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { CLI, CORE, PORT_OFFSETS, ROOT } from "../env.mjs";

export default async function statusUsage({ step, newPage, link, base, token, expect, waitFor, spawnChild, env, home, args }) {
  await step("N12.1", "limit reads off: the server sends no usage control and the page draws none, in the sidebar and the top bar", async () => {
    const answer = await (await fetch(`${base}/api/view/usage`, { headers: { authorization: `Bearer ${token}` } })).json();
    expect(answer.control === null, `the usage answer has a control: ${JSON.stringify(answer.control)}`);
    const p = await newPage(link);
    await p.waitForSelector(".app .sbf .stat", { timeout: 10_000 });
    // The status has answered by now; the usage slot after it stays empty.
    await p.waitForTimeout(1_000);
    const drawn = await p.evaluate(() => ({ side: document.querySelector(".sbf").children[1]?.childElementCount, top: [...document.querySelectorAll(".tpill")].map((x) => x.childElementCount) }));
    expect(drawn.side === 0 && drawn.top.at(-1) === 0, `usage drawn: ${JSON.stringify(drawn)}`);
    await p.close();
  });

  // A HOME of its own: no ticker ran there, limit reads are on and read only that HOME's files.
  const own = join(home, "status-usage-home");
  const claudeDir = join(own, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  const db = join(own, "queue.db");
  const port = args.portBase + PORT_OFFSETS.statusUsageFlow;
  const ownEnv = {
    HOME: own,
    USERPROFILE: own,
    XDG_CONFIG_HOME: join(own, ".config"),
    XDG_DATA_HOME: join(own, ".local", "share"),
    XDG_STATE_HOME: join(own, ".local", "state"),
    XDG_CACHE_HOME: join(own, ".cache"),
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: join(own, ".codex"),
    TIDEGAP_USAGE: "",
    TIDEGAP_USAGE_OAUTH: "",
  };
  const settings = join(claudeDir, "settings.json");
  const marker = "qa ui marker: it's $5";
  writeFileSync(settings, `${JSON.stringify({ model: "opus", statusLine: { type: "command", command: `printf '%s\\n' "qa ui marker: it's \\$5"` } }, null, 2)}\n`);
  const child = spawnChild(process.execPath, [CLI, "ui", "--no-open", "--db", db, "--port", String(port)], { env: ownEnv });
  const ownLink = await waitFor(() => /(http:\/\/127\.0\.0\.1:\d+\/\S*#token=\S+)/.exec(child.output)?.[1], 20_000);
  expect(Boolean(ownLink), `the own page server did not start: ${child.output.trim().split("\n")[0] ?? ""}`);
  const ownBase = `http://127.0.0.1:${port}`;
  const ownToken = /#token=([\w-]+)/.exec(ownLink)[1];
  const api = (path, init = {}) => fetch(`${ownBase}${path}`, { ...init, headers: { authorization: `Bearer ${ownToken}`, ...init.headers } });

  await step("N12.2", "Start it: starts a ticker; the status says it runs and Start it is grey with its reason; a second start gets 409", async () => {
    const before = await (await api("/api/view/status")).json();
    const offered = [...(before.banner?.fixes ?? []), ...(before.dialog?.problems ?? []).flatMap((x) => x.fixes)].find((f) => f.kind === "start");
    expect(offered?.state?.allowed === true, `Start it is not offered: ${JSON.stringify(offered)}`);
    const p = await newPage(ownLink);
    let pid;
    try {
      // The sidebar's status opens the readiness dialog, where the fixes are.
      await p.locator(".sbf .stat button.stb").first().click({ timeout: 10_000 });
      await p.locator(".dlg").getByRole("button", { name: offered.label, exact: true }).first().click({ timeout: 10_000 });
      const { TaskStore } = await import(pathToFileURL(CORE).href);
      pid = await waitFor(() => {
        const store = new TaskStore({ dbPath: db });
        try {
          return JSON.parse(store.getMeta("ui_dispatcher") ?? "{}").pid;
        } finally {
          store.close();
        }
      }, 10_000, 200);
      expect(Number.isInteger(pid) && pid > 1, `no ticker pid in this server's ledger: ${pid}`);
      const again = await api("/api/dispatcher/start", { method: "POST" });
      expect(again.status === 409, `a second start answered ${again.status}`);
      const after = await waitFor(async () => {
        const s = await (await api("/api/view/status")).json();
        const fix = [...(s.banner?.fixes ?? []), ...(s.dialog?.problems ?? []).flatMap((x) => x.fixes)].find((f) => f.kind === "start");
        return !fix || fix.state?.allowed === false ? { fix, rows: JSON.stringify(s.dialog) } : undefined;
      }, 10_000, 250);
      expect(Boolean(after), "Start it is still offered after the start");
      expect(!after.fix || after.fix.state.reason === "Started from this page; it runs now.", `Start it: ${JSON.stringify(after.fix)}`);
      expect(after.rows.includes("yes, running now"), "the status does not say the ticker started from this page runs");
    } finally {
      await p.close();
      // The ticker this step's own server started, by the pid it wrote to this step's own ledger.
      if (Number.isInteger(pid) && pid > 1) {
        const cmd = spawnSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).stdout ?? "";
        if (cmd.includes(" tick ") && cmd.includes(db)) process.kill(pid, "SIGTERM");
      }
    }
  });

  await step("N12.3", "no Claude reading: the control says so; Connect Claude Code wraps the statusLine; the stored command prints the old line and records the reading", async () => {
    const p = await newPage(ownLink);
    try {
      const open = p.locator(".sbf .stat button.stb", { hasText: "Claude limits" });
      await open.waitFor({ timeout: 15_000 });
      await open.click();
      const connect = p.getByRole("button", { name: "Connect Claude Code", exact: true });
      await connect.waitFor({ timeout: 10_000 });
      const said = await p.evaluate(() => document.querySelector(".pop")?.textContent ?? "");
      expect(said.includes("Claude Code does not send its limits to Tidegap yet. Your status line keeps working: Tidegap wraps it."), `the panel says: ${said.slice(0, 300)}`);
      await connect.click();
      await p.getByText("Connected. Limits appear after Claude Code's next reply.").first().waitFor({ timeout: 10_000 });
      const stored = JSON.parse(readFileSync(settings, "utf8")).statusLine.command;
      expect(stored.startsWith("sh -c '") && stored.endsWith(` -- 'printf '\\''%s\\n'\\'' "qa ui marker: it'\\''s \\$5"'`), `stored: ${stored.slice(-80)}`);
      // As Claude Code runs it: through sh, its JSON on stdin, with limit reads on for this child only.
      const input = readFileSync(join(ROOT, "packages", "cli", "test", "fixtures", "usage", "statusline-input.json"));
      const ran = spawnSync("/bin/sh", ["-c", stored], { input, env: { ...env, ...ownEnv }, encoding: "utf8", cwd: own, timeout: 20_000 });
      expect(ran.status === 0 && ran.stdout === `${marker}\n`, `stored command: exit ${ran.status}, printed ${JSON.stringify(ran.stdout)}`);
      const recorded = JSON.parse(readFileSync(join(own, ".tidegap", "usage.json"), "utf8"));
      expect(recorded.claude?.statusline?.data?.five_hour?.pct === 72, "usage.json holds no five_hour reading");
    } finally {
      await p.close();
    }
  });
}
