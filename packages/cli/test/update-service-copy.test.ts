/**
 * The copy the services run (the tick unit's launcher), the dispatcher's
 * vetting and stop, and the listener restart. Every file read, process probe,
 * signal and service-manager call is a fake.
 */

import { describe, expect, it } from "vitest";

import { dispatcherLauncher, execStartLine, plistArguments, readServiceLaunch, splitLauncher } from "../src/update/service-copy.js";
import { restartListener, stopDispatcher, vetDispatcher, type ProcessProbe } from "../src/update/services.js";
import { words } from "../src/update/words.js";

const NODE = "/opt/node 22/bin/node";
const SCRIPT = "/opt/node 22/lib/node_modules/@tidegap/cli/dist/index.js";
const DB = "/home/u/.tidegap/queue.db";
const on = new Set([NODE, SCRIPT]);
const exists = (p: string) => on.has(p);

const plist = (args: string[]) =>
  `<?xml version="1.0"?><plist><dict><key>Label</key><string>com.tidegap.tick</string>\n<key>ProgramArguments</key>\n<array>\n${args.map((a) => `  <string>${a}</string>`).join("\n")}\n</array></dict></plist>`;

describe("the tick unit's launcher", () => {
  it("macOS: node and script from ProgramArguments, XML unescaped, links resolved", () => {
    const text = plist(["/opt/a&amp;b/node", "/link/index.js", "tick", "--db", DB, "--once"]);
    const launch = readServiceLaunch({ platform: "darwin", home: "/home/u", readFile: () => text, realpath: (p) => p.replace("/link", "/real") });
    expect(launch).toEqual({ unit: "/home/u/Library/LaunchAgents/com.tidegap.tick.plist", node: "/opt/a&b/node", script: "/real/index.js", db: DB });
  });

  it("macOS: a one-token launcher (a wrapper binary) has no node", () => {
    const launch = readServiceLaunch({ platform: "darwin", home: "/h", readFile: () => plist(["/usr/local/bin/tidegap", "tick", "--once"]), realpath: (p) => p });
    expect(launch).toMatchObject({ node: undefined, script: "/usr/local/bin/tidegap", db: undefined });
  });

  it("Linux: ExecStart split where both halves exist, paths with spaces kept", () => {
    const unit = `[Service]\nType=oneshot\nExecStart=${NODE} ${SCRIPT} tick --db ${DB} --once\n`;
    const launch = readServiceLaunch({ platform: "linux", home: "/h", readFile: () => unit, exists, realpath: (p) => p });
    expect(launch).toEqual({ unit: "/h/.config/systemd/user/tidegap-tick.service", node: NODE, script: SCRIPT, db: DB });
  });

  it("no unit, an unreadable unit, junk, Windows: no service copy", () => {
    const none = (o: Parameters<typeof readServiceLaunch>[0]) => expect(readServiceLaunch({ home: "/h", realpath: (p) => p, exists, ...o })).toBeUndefined();
    none({ platform: "darwin", readFile: () => undefined });
    none({ platform: "darwin", readFile: () => { throw new Error("EACCES"); } });
    none({ platform: "darwin", readFile: () => "<plist/>" });
    none({ platform: "darwin", readFile: () => plist(["tick"]) });
    none({ platform: "darwin", readFile: () => plist(["/a", "/b", "/c", "tick"]) });
    none({ platform: "linux", readFile: () => "ExecStart=/x/y.js status" });
    none({ platform: "linux", readFile: () => "ExecStart=/not here/x tick --db /d" });
    none({ platform: "win32", readFile: () => plist([NODE, SCRIPT, "tick"]) });
  });

  it("splitLauncher ends for every input: empty, relative, root, no space, only spaces", () => {
    for (const line of ["", "tidegap", "/", " ", "   ", "relative path", "/a /b /c"]) expect(splitLauncher(line, exists)).toBeUndefined();
    expect(splitLauncher(SCRIPT, exists)).toEqual([SCRIPT]);
  });

  it("plistArguments and execStartLine: absent keys read undefined", () => {
    expect(plistArguments("")).toBeUndefined();
    expect(plistArguments(plist([]))).toEqual([]);
    expect(execStartLine("[Service]\nExecStart=\n")).toBeUndefined();
  });

  it("dispatcherLauncher reads the text before ' tick --daemon'", () => {
    expect(dispatcherLauncher(`${NODE} ${SCRIPT} tick --daemon --db ${DB}`, exists)).toEqual([NODE, SCRIPT]);
    expect(dispatcherLauncher(`${NODE} ${SCRIPT} ui`, exists)).toBeUndefined();
  });
});

const STARTED = "2026-12-24T11:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(STARTED) + ms).toISOString();
const probe = (o: Partial<{ alive: boolean; startedAt: string | undefined; args: string | undefined }> = {}): ProcessProbe => ({
  alive: () => o.alive ?? true,
  startedAt: () => ("startedAt" in o ? o.startedAt : STARTED),
  args: () => ("args" in o ? o.args : `${NODE} ${SCRIPT} tick --daemon --db ${DB}`),
});
const record = { pid: 4242, started_at: STARTED };

describe("the dispatcher (KTD9)", () => {
  it("vetted: same pid, a start time within the slack, the argv of a dispatcher of this ledger", () => {
    expect(vetDispatcher(record, DB, probe(), 1)).toBe(true);
    expect(vetDispatcher(record, DB, probe({ startedAt: at(-4_000) }), 1)).toBe(true);
    expect(vetDispatcher(record, DB, probe({ args: `${NODE} ${SCRIPT} tick --daemon --db ${DB} --verbose` }), 1)).toBe(true);
  });

  it("not vetted: dead, reused pid (start time off), another argv or ledger, pid 1, junk pid, this process", () => {
    expect(vetDispatcher(record, DB, probe({ alive: false }), 1)).toBe(false);
    expect(vetDispatcher(record, DB, probe({ startedAt: at(60_000) }), 1)).toBe(false);
    expect(vetDispatcher(record, DB, probe({ startedAt: at(-6_000) }), 1)).toBe(false);
    expect(vetDispatcher(record, DB, probe({ startedAt: undefined }), 1)).toBe(false);
    expect(vetDispatcher(record, DB, probe({ args: "/usr/bin/vim notes.txt" }), 1)).toBe(false);
    expect(vetDispatcher(record, DB, probe({ args: `${NODE} ${SCRIPT} tick --daemon --db ${DB}.old` }), 1)).toBe(false);
    expect(vetDispatcher(record, DB, probe({ args: undefined }), 1)).toBe(false);
    expect(vetDispatcher({ ...record, pid: 1 }, DB, probe(), 7)).toBe(false);
    expect(vetDispatcher({ ...record, pid: 1.5 }, DB, probe(), 7)).toBe(false);
    expect(vetDispatcher(record, DB, probe(), 4242)).toBe(false);
  });

  it("stop: SIGTERM to a vetted pid; an unvetted one is named and never signalled; none or dead says nothing", () => {
    const sent: [number, string | number][] = [];
    const kill = (pid: number, sig: NodeJS.Signals | 0) => void sent.push([pid, sig]);
    expect(stopDispatcher(record, DB, probe(), kill)).toBe(words.dispatcherStopped(4242));
    expect(sent).toEqual([[4242, "SIGTERM"]]);
    sent.length = 0;
    expect(stopDispatcher(record, DB, probe({ args: "/bin/other" }), kill)).toBe(words.dispatcherOld(4242));
    expect(stopDispatcher(record, DB, probe({ alive: false }), kill)).toBeUndefined();
    expect(stopDispatcher(undefined, DB, probe(), kill)).toBeUndefined();
    expect(sent).toEqual([]);
  });
});

describe("the channels listener", () => {
  const exec = (answers: Record<string, { status: number; stdout?: string }>) => {
    const calls: string[] = [];
    const run = async (cmd: string, args: string[]) => {
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      const a = Object.entries(answers).find(([k]) => line.startsWith(k))?.[1] ?? { status: 1 };
      return { status: a.status, stdout: a.stdout ?? "", stderr: "" };
    };
    return Object.assign(run, { calls });
  };
  const unit = (path: string) => (p: string) => p === path;

  it("macOS: kickstart -k only when the plist is on disk and loaded", async () => {
    const plistPath = "/h/Library/LaunchAgents/com.tidegap.channels.plist";
    const loaded = exec({ "launchctl print": { status: 0 }, "launchctl kickstart": { status: 0 } });
    expect(await restartListener({ platform: "darwin", home: "/h", uid: 501, exec: loaded, exists: unit(plistPath) })).toBe(words.listenerRestarted);
    expect(loaded.calls).toEqual(["launchctl print gui/501/com.tidegap.channels", "launchctl kickstart -k gui/501/com.tidegap.channels"]);
    const unloaded = exec({ "launchctl print": { status: 113 } });
    expect(await restartListener({ platform: "darwin", home: "/h", uid: 501, exec: unloaded, exists: unit(plistPath) })).toBeUndefined();
    const none = exec({});
    expect(await restartListener({ platform: "darwin", home: "/h", uid: 501, exec: none, exists: () => false })).toBeUndefined();
    expect(none.calls).toEqual([]);
  });

  it("Linux: systemctl --user restart only when the unit is active", async () => {
    const path = "/h/.config/systemd/user/tidegap-channels.service";
    const active = exec({ "systemctl --user is-active": { status: 0, stdout: "active\n" }, "systemctl --user restart": { status: 0 } });
    expect(await restartListener({ platform: "linux", home: "/h", uid: 1000, exec: active, exists: unit(path) })).toBe(words.listenerRestarted);
    expect(active.calls.at(-1)).toBe("systemctl --user restart tidegap-channels");
    const inactive = exec({ "systemctl --user is-active": { status: 3, stdout: "inactive\n" } });
    expect(await restartListener({ platform: "linux", home: "/h", uid: 1000, exec: inactive, exists: unit(path) })).toBeUndefined();
    const failed = exec({ "systemctl --user is-active": { status: 0, stdout: "active" }, "systemctl --user restart": { status: 1 } });
    expect(await restartListener({ platform: "linux", home: "/h", uid: 1000, exec: failed, exists: unit(path) })).toBe(words.listenerFailed("exit 1"));
  });
});
