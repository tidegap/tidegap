import { describe, expect, it } from "vitest";
import {
  CHANNELS_LAUNCHD_LABEL,
  channelsLaunchdPlist,
  detectInstallMode,
  formatPmsetDate,
  loadLaunchAgent,
  launchdPlist,
  pmsetCommand,
  unloadLaunchAgent,
} from "../src/platform/macos.js";

describe("formatPmsetDate", () => {
  it("pads single-digit components and uses MM/dd/yy HH:mm:ss", () => {
    expect(formatPmsetDate(new Date("2026-05-13T03:07:09Z"))).toMatch(
      /^\d{2}\/\d{2}\/26 \d{2}:\d{2}:\d{2}$/,
    );
  });

  it("is stable for a fixed UTC input in any local timezone", () => {
    const d = new Date(2026, 4, 13, 3, 7, 9);
    expect(formatPmsetDate(d)).toBe("05/13/26 03:07:09");
  });
});

describe("pmsetCommand", () => {
  it("builds the exact shell-quoted command", () => {
    const d = new Date(2026, 4, 13, 3, 7, 9);
    expect(pmsetCommand(d)).toBe('pmset schedule wake "05/13/26 03:07:09"');
  });
});

describe("launchdPlist", () => {
  it("renders a complete plist for laptop install", () => {
    const xml = launchdPlist({
      tickIntervalSec: 300,
      ebbBinaryPath: "/usr/local/bin/tidegap",
      dbPath: "/Users/test/.tidegap/queue.sqlite",
      logPath: "/Users/test/.tidegap/tick.log",
    });
    expect(xml).toContain("<key>Label</key>");
    expect(xml).toContain("<string>com.tidegap.tick</string>");
    expect(xml).toContain("<string>/usr/local/bin/tidegap</string>");
    expect(xml).toContain("<string>tick</string>");
    expect(xml).toContain("<string>--once</string>");
    expect(xml).toContain("<integer>300</integer>");
    expect(xml).toContain("<true/>");
    expect(xml).toContain("/Users/test/.tidegap/queue.sqlite");
    expect(xml).toContain("/Users/test/.tidegap/tick.log");
  });

  it("XML-escapes paths that contain & < > characters", () => {
    const xml = launchdPlist({
      tickIntervalSec: 60,
      ebbBinaryPath: "/usr/bin/tidegap",
      dbPath: "/tmp/a&b/<x>/queue.sqlite",
    });
    expect(xml).toContain("a&amp;b");
    expect(xml).toContain("&lt;x&gt;");
    expect(xml).not.toContain("<x>");
    expect(xml).not.toContain("a&b/");
  });

  it("emits an EnvironmentVariables block when env is supplied", () => {
    const xml = launchdPlist({
      tickIntervalSec: 60,
      ebbBinaryPath: "/usr/bin/tidegap",
      dbPath: "/tmp/q.sqlite",
      env: { ANTHROPIC_API_KEY: "sk-test", FOO: "bar" },
    });
    expect(xml).toContain("<key>EnvironmentVariables</key>");
    expect(xml).toContain("<key>ANTHROPIC_API_KEY</key>");
    expect(xml).toContain("<string>sk-test</string>");
    expect(xml).toContain("<key>FOO</key>");
  });

  it("omits EnvironmentVariables when env is not supplied", () => {
    const xml = launchdPlist({
      tickIntervalSec: 60,
      ebbBinaryPath: "/usr/bin/tidegap",
      dbPath: "/tmp/q.sqlite",
    });
    expect(xml).not.toContain("<key>EnvironmentVariables</key>");
  });

  it("clamps tickIntervalSec to at least 1 second", () => {
    const xml = launchdPlist({
      tickIntervalSec: 0,
      ebbBinaryPath: "/usr/bin/tidegap",
      dbPath: "/tmp/q.sqlite",
    });
    expect(xml).toContain("<integer>1</integer>");
  });
});

describe("detectInstallMode (macOS)", () => {
  const out = (stdout: string, status: number | null = 0) => () => ({ status, stdout, stderr: "" });
  it("an InternalBattery line means laptop", async () => {
    expect(await detectInstallMode(out("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=4653155)\t80%"))).toEqual({
      mode: "laptop",
      reason: "this Mac has a battery",
    });
  });
  it("no battery means server", async () => {
    expect((await detectInstallMode(out("Now drawing from 'AC Power'"))).mode).toBe("server");
  });
  it("pmset that cannot run means server", async () => {
    expect(await detectInstallMode(out("", null))).toEqual({ mode: "server", reason: "could not read the battery state (pmset)" });
  });
});

describe("loadLaunchAgent", () => {
  const unit = { kind: "launchd" as const, label: "com.tidegap.tick", plistPath: "/h/a.plist", uid: 501, changed: true };
  function exec(loaded: boolean, calls: string[]) {
    return (cmd: string, args: string[]) => {
      calls.push([cmd, ...args].join(" "));
      if (args[0] === "print") return { status: loaded ? 0 : 113, stdout: "", stderr: "" };
      if (args[0] === "bootout" && !loaded) return { status: 3, stderr: "No such process", stdout: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
  }
  it("not loaded: bootout (its error ignored), then bootstrap", async () => {
    const calls: string[] = [];
    const r = await loadLaunchAgent(unit, exec(false, calls));
    expect(r).toMatchObject({ ok: true, action: "loaded" });
    expect(calls).toEqual([
      "launchctl print gui/501/com.tidegap.tick",
      "launchctl bootout gui/501/com.tidegap.tick",
      "launchctl bootstrap gui/501 /h/a.plist",
    ]);
  });
  it("loaded and unchanged: nothing", async () => {
    const calls: string[] = [];
    expect((await loadLaunchAgent({ ...unit, changed: false }, exec(true, calls))).action).toBe("unchanged");
    expect(calls).toHaveLength(1);
  });
  it("loaded, changed and busy: deferred with the manual command", async () => {
    const calls: string[] = [];
    const r = await loadLaunchAgent({ ...unit, busy: "Still running: t-1." }, exec(true, calls));
    expect(r.action).toBe("deferred");
    expect(r.manual).toBe("launchctl bootout gui/501/com.tidegap.tick; launchctl bootstrap gui/501 /h/a.plist");
    expect(r.message).toContain("Still running: t-1.");
    expect(calls).toHaveLength(1);
  });
  it.each([
    ["loads", "loaded"],
    ["fails", "deferred"],
  ])("busy, and print fails: no bootout, which could end the run; bootstrap %s: %s", async (how, action) => {
    const calls: string[] = [];
    const fake = exec(false, calls);
    const r = await loadLaunchAgent({ ...unit, busy: "Still running: t-1." }, (cmd, args) => {
      const out = fake(cmd, args);
      return args[0] === "bootstrap" && how === "fails" ? { status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" } : out;
    });
    expect(r).toMatchObject({ ok: true, action });
    expect(calls).toEqual(["launchctl print gui/501/com.tidegap.tick", "launchctl bootstrap gui/501 /h/a.plist"]);
    if (action === "deferred") {
      expect(r.message).toContain("Input/output error). Still running: t-1.");
      expect(r.manual).toBe("launchctl bootout gui/501/com.tidegap.tick; launchctl bootstrap gui/501 /h/a.plist");
    }
  });
});

describe("channelsLaunchdPlist", () => {
  it("keeps `tidegap channels serve` alive under com.tidegap.channels", () => {
    const xml = channelsLaunchdPlist({ launcher: ["/usr/bin/node", "/opt/tidegap/index.js"], dbPath: "/h/.tidegap/queue.db", logPath: "/h/.tidegap/logs/channels.log" });
    expect(xml).toContain(`<string>${CHANNELS_LAUNCHD_LABEL}</string>`);
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(xml).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>60<\/integer>/);
    expect(xml).toContain("<string>channels</string>\n    <string>serve</string>\n    <string>--db</string>\n    <string>/h/.tidegap/queue.db</string>");
    expect(xml).not.toContain("StartInterval");
  });
});

describe("unloadLaunchAgent", () => {
  it("boots out a loaded agent and treats a not-loaded one as done", async () => {
    const calls: string[] = [];
    const loaded = await unloadLaunchAgent("com.tidegap.channels", 501, (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return { status: 0, stdout: "", stderr: "" };
    });
    expect(loaded.ok).toBe(true);
    expect(calls).toEqual(["launchctl print gui/501/com.tidegap.channels", "launchctl bootout gui/501/com.tidegap.channels"]);
    const idle = await unloadLaunchAgent("com.tidegap.channels", 501, () => ({ status: 113, stdout: "", stderr: "" }));
    expect(idle).toMatchObject({ ok: true, action: "unchanged" });
  });
});
