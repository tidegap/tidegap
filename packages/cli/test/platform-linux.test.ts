import { describe, expect, it } from "vitest";
import {
  channelsSystemdService,
  loadSystemdUnit,
  rtcwakeCommand,
  systemdService,
  systemdTimer,
  unloadSystemdUnit,
} from "../src/platform/linux.js";
import { runCommand } from "../src/platform/index.js";

describe("rtcwakeCommand", () => {
  it("builds an `rtcwake -m no -t <epoch>` for a fixed UTC date", () => {
    // 2026-05-13T03:07:09Z → 1778288829
    const d = new Date("2026-05-13T03:07:09Z");
    const epoch = Math.floor(d.getTime() / 1000);
    expect(rtcwakeCommand(d)).toBe(`rtcwake -m no -t ${epoch}`);
  });

  it("uses `-m no` so the machine is not actually suspended", () => {
    const d = new Date(0);
    expect(rtcwakeCommand(d)).toContain("-m no");
    expect(rtcwakeCommand(d)).not.toContain("-m mem");
  });
});

describe("systemdService", () => {
  it("renders a complete oneshot service unit", () => {
    const unit = systemdService({
      ebbBinaryPath: "/usr/local/bin/tidegap",
      dbPath: "/home/test/.tidegap/queue.sqlite",
      logPath: "/home/test/.tidegap/tick.log",
    });
    expect(unit).toContain("[Unit]");
    expect(unit).toContain("Description=Tidegap cron-tick drain");
    expect(unit).toContain("[Service]");
    expect(unit).toContain("Type=oneshot");
    expect(unit).toContain(
      "ExecStart=/usr/local/bin/tidegap tick --db /home/test/.tidegap/queue.sqlite --once",
    );
    expect(unit).toContain("EnvironmentFile=-%h/.config/tidegap/env");
    expect(unit).toContain("StandardOutput=append:/home/test/.tidegap/tick.log");
    expect(unit).toContain("StandardError=append:/home/test/.tidegap/tick.log");
    expect(unit).toContain("[Install]");
    expect(unit).toContain("WantedBy=default.target");
  });

  it("emits Environment= lines when env is supplied", () => {
    const unit = systemdService({
      ebbBinaryPath: "/usr/bin/tidegap",
      dbPath: "/tmp/q.sqlite",
      env: { ANTHROPIC_API_KEY: "sk-test", FOO: "bar" },
    });
    expect(unit).toContain("Environment=ANTHROPIC_API_KEY=sk-test");
    expect(unit).toContain("Environment=FOO=bar");
  });

  it("omits Environment= lines when env is not supplied", () => {
    const unit = systemdService({
      ebbBinaryPath: "/usr/bin/tidegap",
      dbPath: "/tmp/q.sqlite",
    });
    expect(unit).not.toMatch(/^Environment=/m);
  });
});

describe("systemdTimer", () => {
  it("renders a complete timer unit with OnUnitActiveSec", () => {
    const unit = systemdTimer({ tickIntervalSec: 300 });
    expect(unit).toContain("[Unit]");
    expect(unit).toContain("Description=Run tidegap-tick every 300 seconds");
    expect(unit).toContain("[Timer]");
    expect(unit).toContain("OnBootSec=30s");
    expect(unit).toContain("OnUnitActiveSec=300s");
    expect(unit).toContain("Unit=tidegap-tick.service");
    expect(unit).toContain("[Install]");
    expect(unit).toContain("WantedBy=timers.target");
  });

  it("clamps tickIntervalSec to at least 1 second", () => {
    const unit = systemdTimer({ tickIntervalSec: 0 });
    expect(unit).toContain("OnUnitActiveSec=1s");
  });
});

describe("loadSystemdUnit", () => {
  const unit = { kind: "systemd" as const, unit: "tidegap-tick.timer", changed: true };
  function exec(active: boolean, calls: string[], fail?: string) {
    return (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(" "));
      if (args[1] === "is-active") return { status: active ? 0 : 3, stdout: "", stderr: "" };
      if (fail && args.includes(fail)) return { status: 1, stdout: "", stderr: "Failed to connect to bus" };
      return { status: 0, stdout: "", stderr: "" };
    };
  }
  it("runs daemon-reload then enable --now", async () => {
    const calls: string[] = [];
    expect((await loadSystemdUnit(unit, exec(false, calls))).action).toBe("loaded");
    expect(calls.slice(1)).toEqual(["systemctl --user daemon-reload", "systemctl --user enable --now tidegap-tick.timer"]);
  });
  it("active and unchanged: nothing", async () => {
    const calls: string[] = [];
    expect((await loadSystemdUnit({ ...unit, changed: false }, exec(true, calls))).action).toBe("unchanged");
    expect(calls).toHaveLength(1);
  });
  it("a failed step reports the error and the manual command", async () => {
    const r = await loadSystemdUnit(unit, exec(false, [], "daemon-reload"));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("Failed to connect to bus");
    expect(r.manual).toContain("enable --now tidegap-tick.timer");
  });
});

describe("channelsSystemdService", () => {
  it("runs `tidegap channels serve` as a restarting service", () => {
    const unit = channelsSystemdService({ launcher: ["/usr/bin/node", "/opt/tidegap/index.js"], dbPath: "/h/.tidegap/queue.db", logPath: "/h/.tidegap/logs/channels.log" });
    expect(unit).toContain("ExecStart=/usr/bin/node /opt/tidegap/index.js channels serve --db /h/.tidegap/queue.db");
    expect(unit).toContain("Type=simple");
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("EnvironmentFile=-%h/.config/tidegap/env");
  });

  it("unloadSystemdUnit runs disable --now", async () => {
    const calls: string[] = [];
    const res = await unloadSystemdUnit("tidegap-channels.service", (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return { status: 0, stdout: "", stderr: "" };
    });
    expect(res.ok).toBe(true);
    expect(calls).toEqual(["systemctl --user disable --now tidegap-channels.service"]);
  });
});

describe("runCommand, the real platform exec (run here on node, never on a service manager)", () => {
  it("answers without blocking: timers run while the command runs, and the exit code comes back", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    try {
      const out = await runCommand(process.execPath, ["-e", "setTimeout(() => process.exit(3), 300)"]);
      expect(out.status).toBe(3);
      expect(ticks).toBeGreaterThan(5);
    } finally {
      clearInterval(timer);
    }
    expect(await runCommand(process.execPath, ["-e", "process.stdout.write('ok')"])).toEqual({ status: 0, stdout: "ok", stderr: "" });
  });

  it("a command past its timeout is stopped and counts as not run, with the reason", async () => {
    const out = await runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], 100);
    expect(out.status).toBeNull();
    expect(out.stderr).toMatch(/did not answer in 1 s/);
    expect((await runCommand("/nonexistent/tidegap-no-such-command", [])).status).toBeNull();
  });

  it("a command that ignores SIGTERM, or leaves a process holding its output, still answers soon after its timeout", async () => {
    const t0 = Date.now();
    const stubborn = await runCommand(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], 100);
    expect(stubborn.status).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_000);
    const t1 = Date.now();
    const holder = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' }); setInterval(() => {}, 1000)";
    const held = await runCommand(process.execPath, ["-e", holder], 100);
    expect(held).toEqual({ status: null, stdout: "", stderr: expect.stringMatching(/did not answer in 1 s/) });
    expect(Date.now() - t1).toBeLessThan(2_500);
  });
});
