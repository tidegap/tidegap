/**
 * Log rotation by size (R11, KTD9): `rotateOwnLog` in process, and the
 * built CLI (`pnpm build` first) as launchd, systemd and the page's
 * dispatcher run it: stdout and stderr appended to the default log.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { LAST_TICK_META_KEY, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOG_ROTATE_BYTES, rotateOwnLog } from "../src/logs/rotate.js";

// writeSync and ftruncateSync can be made to fail (a full disk, a crash before the truncation).
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, writeSync: vi.fn(actual.writeSync), ftruncateSync: vi.fn(actual.ftruncateSync), statfsSync: vi.fn(actual.statfsSync) };
});

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(cliRoot, "dist", "index.js");
const rotateJs = pathToFileURL(join(cliRoot, "dist", "logs", "rotate.js")).href;

let root: string;
let logs: string;
let log: string;
const fds: number[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tidegap-rotate-"));
  logs = join(root, ".tidegap", "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  log = join(logs, "tick.log");
});
afterEach(() => {
  for (const fd of fds.splice(0)) closeSync(fd);
  vi.mocked(fs.writeSync).mockReset();
  vi.mocked(fs.ftruncateSync).mockReset();
  vi.mocked(fs.statfsSync).mockReset();
  try {
    chmodSync(logs, 0o700);
  } catch {
    // already gone
  }
  rmSync(root, { recursive: true, force: true });
});

/** Numbered lines of 100 bytes: `<prefix> <n>`, padded. */
function lines(prefix: string, from: number, count: number): string {
  let out = "";
  for (let i = from; i < from + count; i++) out += `${prefix} ${String(i).padStart(8, "0")} `.padEnd(99, ".") + "\n";
  return out;
}

/** The file as launchd and systemd open it: append, created 0600. */
function appendFd(path: string): number {
  const fd = openSync(path, "a", 0o600);
  fds.push(fd);
  return fd;
}

function fill(path: string, bytes: number): Buffer {
  const content = Buffer.from(lines("old", 0, Math.ceil(bytes / 100))).subarray(0, bytes);
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
  return content;
}

const mode = (p: string) => statSync(p).mode & 0o777;

describe("rotateOwnLog", () => {
  it("at and below 5 MiB leaves the log; at 5 MiB + 1 B copies it to .1 (mode 0600) and truncates it in place", () => {
    fill(log, LOG_ROTATE_BYTES);
    const fd = appendFd(log);
    expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd] })).toBeUndefined();
    expect(statSync(log).size).toBe(LOG_ROTATE_BYTES);
    fs.appendFileSync(log, "x");
    const before = readFileSync(log);
    const ino = statSync(log).ino;
    expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd] })).toBe(log);
    expect(readFileSync(`${log}.1`).equals(before)).toBe(true);
    expect(statSync(log)).toMatchObject({ size: 0, ino });
    expect([mode(log), mode(`${log}.1`)]).toEqual([0o600, 0o600]);
    expect(readdirSync(logs).sort()).toEqual(["tick.log", "tick.log.1"]);
  });

  it("an older .1 is replaced, with mode 0600 whatever its mode was; the files stay under 10 MiB per log", () => {
    writeFileSync(`${log}.1`, "older generation\n", { mode: 0o644 });
    chmodSync(`${log}.1`, 0o644);
    const content = fill(log, LOG_ROTATE_BYTES + 100);
    rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log)] });
    expect(readFileSync(`${log}.1`).equals(content)).toBe(true);
    expect(mode(`${log}.1`)).toBe(0o600);
    expect(statSync(log).size + statSync(`${log}.1`).size).toBeLessThanOrEqual(10 * 1024 * 1024);
  });

  it("the next write of an append descriptor lands at offset 0: no hole of NULs", () => {
    fill(log, 2_000);
    const fd = appendFd(log);
    rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000 });
    fs.writeSync(fd, "next line\n");
    expect(readFileSync(log, "utf8")).toBe("next line\n");
  });

  describe("only the default logs", () => {
    it("a descriptor that is /dev/null, a FIFO, or a file the user chose is left alone, and so is the default log", () => {
      const big = fill(log, 2_000);
      const mine = join(root, "my.log");
      fill(mine, 2_000);
      const fifo = join(root, "fifo");
      execFileSync("mkfifo", [fifo]);
      const others = [openSync("/dev/null", "a"), openSync(fifo, "r+"), openSync(mine, "a")];
      fds.push(...others);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: others, limit: 1_000 })).toBeUndefined();
      expect(readFileSync(log).equals(big)).toBe(true);
      expect(statSync(mine).size).toBe(2_000);
      expect(existsSync(`${log}.1`) || existsSync(`${mine}.1`)).toBe(false);
    });

    it("a default path that is a link to the user's file is left alone", () => {
      const mine = join(root, "my.log");
      fill(mine, 2_000);
      symlinkSync(mine, log);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(mine)], limit: 1_000 })).toBeUndefined();
      expect(statSync(mine).size).toBe(2_000);
      expect(existsSync(`${log}.1`)).toBe(false);
    });

    it("a log name the caller does not list is left alone (the tick never rotates channels.log)", () => {
      const channels = join(logs, "channels.log");
      fill(channels, 2_000);
      expect(rotateOwnLog(["tick.log", "ui-tick.log"], { logDir: logs, fds: [appendFd(channels)], limit: 1_000 })).toBeUndefined();
      expect(statSync(channels).size).toBe(2_000);
    });

    it("a hard-linked default log is left alone: the other name may be a file the user keeps", () => {
      const content = fill(log, 2_000);
      fs.linkSync(log, join(root, "kept.log"));
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log)], limit: 1_000 })).toBeUndefined();
      expect(readFileSync(log).equals(content)).toBe(true);
      expect(existsSync(`${log}.1`)).toBe(false);
    });

    it("a .1 that is a link is replaced, never written through", () => {
      const content = fill(log, 2_000);
      const elsewhere = join(root, "elsewhere.txt");
      writeFileSync(elsewhere, "the user's file\n");
      symlinkSync(elsewhere, `${log}.1`);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log)], limit: 1_000 })).toBe(log);
      expect(readFileSync(elsewhere, "utf8")).toBe("the user's file\n");
      expect(fs.lstatSync(`${log}.1`).isFile()).toBe(true);
      expect(readFileSync(`${log}.1`).equals(content)).toBe(true);
    });

    it("a log that starts with a NUL (a writer without append left a hole) is not rotated again: the good .1 stays", () => {
      writeFileSync(`${log}.1`, "the lines of the last rotation\n");
      const fd = openSync(log, "w", 0o600);
      fds.push(fd);
      fs.writeSync(fd, "a line after the hole\n", 2_000);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000, retryAfterMs: 0 })).toBeUndefined();
      expect(readFileSync(`${log}.1`, "utf8")).toBe("the lines of the last rotation\n");
      expect(statSync(log).size).toBe(2_022);
    });

    // On Linux the kernel's own /proc flags; elsewhere the same flags as Linux would show (O_RDWR, or O_WRONLY | O_APPEND), so every platform runs these.
    const fdInfo = (plain: number) =>
      process.platform === "linux" ? undefined : (fd: number) => (fd === plain ? "pos:\t0\nflags:\t0100002\n" : "pos:\t0\nflags:\t0102001\n");

    it("a descriptor without O_APPEND (Linux shows its flags) is left alone, also when the other one appends", () => {
      fill(log, 2_000);
      const plain = openSync(log, "r+");
      fds.push(plain);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log), plain], limit: 1_000, fdInfo: fdInfo(plain) })).toBeUndefined();
      expect(statSync(log).size).toBe(2_000);
    });

    it("a descriptor without O_APPEND (Linux shows its flags) is left alone: a truncation would leave a hole at its next write", () => {
      fill(log, 2_000);
      const fd = openSync(log, "r+");
      fds.push(fd);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000, fdInfo: fdInfo(fd) })).toBeUndefined();
      expect(statSync(log).size).toBe(2_000);
    });
  });

  describe("a log it cannot rotate stays as it was, and nothing is printed", () => {
    const quiet = () => {
      const out = vi.spyOn(process.stdout, "write");
      const err = vi.spyOn(process.stderr, "write");
      return () => {
        const n = out.mock.calls.length + err.mock.calls.length;
        out.mockRestore();
        err.mockRestore();
        return n;
      };
    };

    it.skipIf(process.getuid?.() === 0)("a read-only folder (EACCES)", () => {
      const content = fill(log, 2_000);
      const fd = appendFd(log);
      chmodSync(logs, 0o500);
      const printed = quiet();
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000 })).toBeUndefined();
      expect(printed()).toBe(0);
      chmodSync(logs, 0o700);
      expect(readFileSync(log).equals(content)).toBe(true);
      expect(readdirSync(logs)).toEqual(["tick.log"]);
    });

    it.skipIf(process.getuid?.() === 0)("a log this user cannot read (EACCES)", () => {
      const content = fill(log, 2_000);
      const fd = appendFd(log);
      chmodSync(log, 0o200);
      const printed = quiet();
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000 })).toBeUndefined();
      expect(printed()).toBe(0);
      chmodSync(log, 0o600);
      expect(readFileSync(log).equals(content)).toBe(true);
      expect(readdirSync(logs)).toEqual(["tick.log"]);
    });

    it("a full disk (ENOSPC while copying)", () => {
      const content = fill(log, 2_000);
      const fd = appendFd(log);
      vi.mocked(fs.writeSync).mockImplementationOnce(() => {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      });
      const printed = quiet();
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000 })).toBeUndefined();
      expect(printed()).toBe(0);
      expect(readFileSync(log).equals(content)).toBe(true);
      expect(readdirSync(logs)).toEqual(["tick.log"]);
    });
  });

  describe("a rotation that cannot succeed is not tried on every call", () => {
    it("a disk without room for the copy: nothing is written, and this process waits 15 minutes before it tries again", () => {
      const content = fill(log, 2_000);
      const fd = appendFd(log);
      vi.mocked(fs.statfsSync).mockReturnValue({ bsize: 4096, bavail: 1 } as never);
      const writes = vi.mocked(fs.writeSync).mock.calls.length;
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000 })).toBeUndefined();
      expect(vi.mocked(fs.writeSync).mock.calls.length).toBe(writes);
      expect(readFileSync(log).equals(content)).toBe(true);
      expect(readdirSync(logs)).toEqual(["tick.log"]);
      vi.mocked(fs.statfsSync).mockReset();
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000 })).toBeUndefined();
      expect(readFileSync(log).equals(content)).toBe(true);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000, retryAfterMs: 0 })).toBe(log);
    });

    it("a .1 that is a folder: nothing is copied, the folder and the log stay", () => {
      const content = fill(log, 2_000);
      mkdirSync(`${log}.1`);
      const writes = vi.mocked(fs.writeSync).mock.calls.length;
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log)], limit: 1_000, retryAfterMs: 0 })).toBeUndefined();
      expect(vi.mocked(fs.writeSync).mock.calls.length).toBe(writes);
      expect(readFileSync(log).equals(content)).toBe(true);
      expect(statSync(`${log}.1`).isDirectory()).toBe(true);
      expect(readdirSync(logs).sort()).toEqual(["tick.log", "tick.log.1"]);
    });
  });

  describe("a crash between the copy and the truncation", () => {
    it("leaves the whole log in place; the next run copies it again with the newest lines, nothing twice", () => {
      const old = fill(log, 2_000);
      const fd = appendFd(log);
      vi.mocked(fs.ftruncateSync).mockImplementationOnce(() => {
        throw new Error("killed");
      });
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000 })).toBeUndefined();
      expect(readFileSync(log).equals(old)).toBe(true);
      expect(readFileSync(`${log}.1`).equals(old)).toBe(true);
      const newest = lines("new", 0, 3);
      fs.writeSync(fd, newest);
      // The next run is a new process: no wait after the failure.
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [fd], limit: 1_000, retryAfterMs: 0 })).toBe(log);
      expect(readFileSync(`${log}.1`, "utf8")).toBe(old.toString() + newest);
      expect(statSync(log).size).toBe(0);
    });

    it("a dead process's copy file and lock (older than a minute) do not stop the next run", () => {
      const content = fill(log, 2_000);
      writeFileSync(`${log}.1.tmp`, "half a copy");
      writeFileSync(`${log}.rotate.lock`, "");
      const old = new Date(Date.now() - 120_000);
      utimesSync(`${log}.rotate.lock`, old, old);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log)], limit: 1_000 })).toBe(log);
      expect(readFileSync(`${log}.1`).equals(content)).toBe(true);
      expect(readdirSync(logs).sort()).toEqual(["tick.log", "tick.log.1"]);
    });

    it("a lock dated in the future (the clock was set back) does not stop rotations until the clock reaches it", () => {
      const content = fill(log, 2_000);
      writeFileSync(`${log}.rotate.lock`, "");
      const ahead = new Date(Date.now() + 30 * 86_400_000);
      utimesSync(`${log}.rotate.lock`, ahead, ahead);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log)], limit: 1_000 })).toBe(log);
      expect(readFileSync(`${log}.1`).equals(content)).toBe(true);
      expect(readdirSync(logs).sort()).toEqual(["tick.log", "tick.log.1"]);
    });

    it("a link or a folder at the lock's name: no rotation, no endless retry, nothing left behind", () => {
      fill(log, 2_000);
      symlinkSync(join(root, "nowhere"), `${log}.rotate.lock`);
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log)], limit: 1_000, retryAfterMs: 0 })).toBeUndefined();
      rmSync(`${log}.rotate.lock`);
      mkdirSync(`${log}.rotate.lock`);
      utimesSync(`${log}.rotate.lock`, new Date(0), new Date(0));
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log)], limit: 1_000, retryAfterMs: 0 })).toBeUndefined();
      expect(statSync(log).size).toBe(2_000);
      expect(readdirSync(logs).sort()).toEqual(["tick.log", "tick.log.rotate.lock"]);
    });

    it("a fresh lock (another process is rotating) skips the rotation", () => {
      fill(log, 2_000);
      writeFileSync(`${log}.rotate.lock`, "");
      expect(rotateOwnLog(["tick.log"], { logDir: logs, fds: [appendFd(log)], limit: 1_000 })).toBeUndefined();
      expect(statSync(log).size).toBe(2_000);
      expect(existsSync(`${log}.1`)).toBe(false);
    });
  });
});

describe("real processes", () => {
  it.skipIf(!existsSync(cli))("a writer on an append descriptor (as launchd opens it) that rotates between its writes loses and repeats no line", async () => {
    // The child is the log's writer: stdout and stderr are one append descriptor, as launchd gives them.
    const script = `
      const { rotateOwnLog } = await import(${JSON.stringify(rotateJs)});
      let rotations = 0;
      for (let i = 0; i < 3000; i++) {
        if (rotateOwnLog(["tick.log"], { logDir: ${JSON.stringify(logs)}, limit: 200_000 })) rotations++;
        (i % 2 ? process.stdout : process.stderr).write(\`line \${String(i).padStart(6, "0")} \`.padEnd(99, ".") + "\\n");
      }
      process.exitCode = rotations === 1 ? 0 : 10 + rotations;`;
    const fd = appendFd(log);
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", fd, fd], env: { ...process.env, HOME: root }, timeout: 60_000 });
    expect(r.status).toBe(0);
    const all = readFileSync(`${log}.1`, "utf8") + readFileSync(log, "utf8");
    expect(all.includes("\0")).toBe(false);
    const got = all.split("\n").filter(Boolean).map((l) => Number(l.slice(5, 11)));
    expect(got).toEqual(Array.from({ length: 3000 }, (_, i) => i));
    expect(statSync(log).size).toBeGreaterThan(0);
  });

  it.skipIf(!existsSync(cli))("stdout and stderr opened apart (launchd opens StandardOutPath and StandardErrorPath each for append): both write at the new end", async () => {
    const script = `
      const { rotateOwnLog } = await import(${JSON.stringify(rotateJs)});
      let rotations = 0;
      for (let i = 0; i < 3000; i++) {
        if (rotateOwnLog(["tick.log"], { logDir: ${JSON.stringify(logs)}, limit: 200_000 })) rotations++;
        (i % 2 ? process.stdout : process.stderr).write(\`line \${String(i).padStart(6, "0")} \`.padEnd(99, ".") + "\\n");
      }
      process.exitCode = rotations === 1 ? 0 : 10 + rotations;`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", appendFd(log), appendFd(log)], env: { ...process.env, HOME: root }, timeout: 60_000 });
    expect(r.status).toBe(0);
    const all = readFileSync(`${log}.1`, "utf8") + readFileSync(log, "utf8");
    expect(all.includes("\0")).toBe(false);
    expect(all.split("\n").filter(Boolean).map((l) => Number(l.slice(5, 11)))).toEqual(Array.from({ length: 3000 }, (_, i) => i));
  });

  it.skipIf(!existsSync(cli))("four processes rotating at once: exactly one copies, the .1 is the whole log, nothing is copied twice", async () => {
    const content = fill(log, 4 * LOG_ROTATE_BYTES);
    const script = `
      const { rotateOwnLog } = await import(${JSON.stringify(rotateJs)});
      const start = Number(process.argv[1]);
      while (Date.now() < start) {}
      process.stdout.write(rotateOwnLog(["tick.log"], { logDir: ${JSON.stringify(logs)}, fds: [3], limit: 1_000 }) ? "rotated" : "skipped");`;
    const start = Date.now() + 500;
    const runs = Array.from({ length: 4 }, () => {
      const fd = appendFd(log);
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, String(start)], { stdio: ["ignore", "pipe", "inherit", fd], env: { ...process.env, HOME: root } });
      let out = "";
      child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
      return new Promise<string>((res) => child.on("exit", () => res(out)));
    });
    const outcomes = await Promise.all(runs);
    expect(outcomes.filter((o) => o === "rotated")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "skipped")).toHaveLength(3);
    expect(readFileSync(`${log}.1`).equals(content)).toBe(true);
    expect(statSync(log).size).toBe(0);
    expect(readdirSync(logs).sort()).toEqual(["tick.log", "tick.log.1"]);
  });
});

describe("the CLI rotates its default log (built CLI, temp HOME)", () => {
  let shims: string;
  beforeEach(() => {
    // The service tools answer nothing, so no run reads the user's units or processes.
    shims = join(root, "shims");
    mkdirSync(shims);
    for (const name of ["launchctl", "systemctl", "pmset", "osascript", "security", "terminal-notifier", "open", "xdg-open", "ps"]) {
      writeFileSync(join(shims, name), "#!/bin/sh\nexit 1\n");
      chmodSync(join(shims, name), 0o755);
    }
  });
  function env(extra: Record<string, string> = {}): Record<string, string> {
    return {
      PATH: `${shims}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: root,
      XDG_CONFIG_HOME: join(root, ".config"),
      TIDEGAP_USAGE: "off",
      TIDEGAP_UPDATE_CHECK: "off",
      TIDEGAP_NO_NOTIFY: "1",
      NODE_DISABLE_COMPILE_CACHE: "1",
      ...extra,
    };
  }

  it.skipIf(!existsSync(cli))("tick --once run by the unit: the old log goes to .1, tick.log holds this tick's line, status still reads the tick", () => {
    const content = fill(log, LOG_ROTATE_BYTES + 1);
    const fd = appendFd(log);
    const r = spawnSync(process.execPath, [cli, "tick", "--once"], { stdio: ["ignore", fd, fd], env: env({ INVOCATION_ID: "test" }), cwd: root, timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(readFileSync(`${log}.1`).equals(content)).toBe(true);
    expect(readFileSync(log, "utf8")).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z tick: /);
    expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    expect([mode(log), mode(`${log}.1`)]).toEqual([0o600, 0o600]);
    // Readiness reads the ledger, never the log: right after a rotation it still sees this tick.
    const store = new TaskStore({ dbPath: join(root, ".tidegap", "queue.db") });
    expect(store.getMeta(LAST_TICK_META_KEY)).toBeDefined();
    store.close();
    for (const content of ["", "one line\n"]) {
      writeFileSync(log, content);
      const status = spawnSync(process.execPath, [cli, "status", "--json"], { encoding: "utf8", env: env(), cwd: root, timeout: 60_000 });
      expect(JSON.parse(status.stdout).ticker).toMatchObject({ recent: true });
    }
  });

  it.skipIf(!existsSync(cli))("tick --once to a terminal-less pipe, or to a file the user chose, rotates nothing", () => {
    const mine = join(root, "my.log");
    const content = fill(mine, LOG_ROTATE_BYTES + 1);
    const r = spawnSync(process.execPath, [cli, "tick", "--once"], { stdio: ["ignore", appendFd(mine), "pipe"], env: env(), cwd: root, timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(readFileSync(mine).subarray(0, content.length).equals(content)).toBe(true);
    expect(readdirSync(root).filter((f) => f.startsWith("my.log"))).toEqual(["my.log"]);
  });

  it.skipIf(!existsSync(cli))("the page's dispatcher (tick --daemon into ui-tick.log) rotates on a later tick, between its own lines", async () => {
    const ui = join(logs, "ui-tick.log");
    const fd = appendFd(ui);
    const child = spawn(process.execPath, [cli, "tick", "--daemon", "--interval", "1"], { stdio: ["ignore", fd, fd], env: env(), cwd: root });
    try {
      const deadline = Date.now() + 20_000;
      const ticks = () => (existsSync(ui) ? readFileSync(ui, "utf8").split("\n").filter((l) => l.includes(" tick: ")).length : 0);
      while (ticks() < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      // The log grows past the limit between two ticks (as a long day of lines would). This test is a second writer:
      // it holds the rotation lock while it writes, or the daemon could copy and truncate in the middle of its write.
      writeFileSync(`${ui}.rotate.lock`, "");
      fs.appendFileSync(ui, lines("old", 0, LOG_ROTATE_BYTES / 100 + 1));
      rmSync(`${ui}.rotate.lock`);
      // `.1` appears at the rename, before the truncation: wait for the truncation.
      while (statSync(ui).size > LOG_ROTATE_BYTES && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      while (ticks() < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(existsSync(`${ui}.1`)).toBe(true);
      expect(statSync(`${ui}.1`).size).toBeGreaterThan(LOG_ROTATE_BYTES);
      expect(readFileSync(ui, "utf8")).not.toContain("old ");
      expect(readFileSync(ui, "utf8").includes("\0")).toBe(false);
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => child.on("exit", r));
    }
  });
});
