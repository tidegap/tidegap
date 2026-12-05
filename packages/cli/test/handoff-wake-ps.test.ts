/**
 * `psIdentity`, the waiter's one look at the process table, and its walk up
 * to the `claude` process, against `ps`
 * outputs a test describes: `execFileSync` and `process.kill` are fakes, so
 * no real process is read or signalled.
 */

import { execFileSync } from "node:child_process";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultWaiterProcess, psIdentity } from "../src/handoff/waiter.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
}));

const ps = vi.mocked(execFileSync);
const CLAUDE_ROW = "  100     1   501 Sun Nov  1 09:00:00 2026 /usr/local/bin/claude\n";
const CLAUDE = { ppid: 1, id: "501 Sun Nov 1 09:00:00 2026 /usr/local/bin/claude" };

/** `ps` that fails as `execFileSync` does: an error carrying what it printed. */
function psFails(stdout: string, extra: Record<string, unknown> = {}): void {
  ps.mockImplementation(() => {
    throw Object.assign(new Error("Command failed: ps"), { stdout, ...extra });
  });
}

/** `process.kill(pid, 0)` for the pids in `running`; any other pid is gone (or, with `eperm`, another user's). */
function alive(running: number[], eperm: number[] = []): void {
  vi.spyOn(process, "kill").mockImplementation(((pid: number) => {
    if (running.includes(pid)) return true;
    throw Object.assign(new Error("kill"), { code: eperm.includes(pid) ? "EPERM" : "ESRCH" });
  }) as typeof process.kill);
}

beforeEach(() => {
  ps.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** `ps` per pid: the row in `rows` for the one pid asked, or a failure as `fails` gives for it. */
function psPerPid(rows: Record<number, string>, fails: Record<number, Record<string, unknown>> = {}): void {
  ps.mockImplementation(((_cmd: string, args: readonly string[]) => {
    const pid = Number(args[args.length - 1]);
    const out = rows[pid] ?? "";
    const fail = fails[pid] ?? (out ? undefined : { status: 1 });
    if (fail) throw Object.assign(new Error("Command failed: ps"), { stdout: out, ...fail });
    return out;
  }) as never);
}

const HOOK_ROW = "  200   100   501 Sun Nov  1 09:00:05 2026 /bin/sh\n";
const HOOK = { ppid: 100, id: "501 Sun Nov 1 09:00:05 2026 /bin/sh" };

describe("psIdentity", () => {
  it("runs one ps per pid (a ps naming several pids scans the whole table on macOS) and answers in input order", () => {
    psPerPid({ 100: CLAUDE_ROW, 200: HOOK_ROW });
    expect(psIdentity([200, 100])).toEqual([HOOK, CLAUDE]);
    expect(ps).toHaveBeenCalledTimes(2);
    expect(ps.mock.calls.map((c) => c[1])).toEqual([
      ["-o", "pid=,ppid=,uid=,lstart=,comm=", "-p", "200"],
      ["-o", "pid=,ppid=,uid=,lstart=,comm=", "-p", "100"],
    ]);
  });

  it("a pid missing from a ps that ran is gone", () => {
    ps.mockReturnValue("");
    expect(psIdentity([200])).toEqual([undefined]);
  });

  it("ps that exits 1 for a gone pid: gone when kill says so; the other pid keeps its row", () => {
    psPerPid({ 100: CLAUDE_ROW });
    alive([100]);
    expect(psIdentity([100, 200])).toEqual([CLAUDE, undefined]);
  });

  it("a ps timeout keeps the complete row; a pid still running whose row was cut off is unknown (null), not gone", () => {
    // Cut off in the middle of the row.
    psPerPid({ 100: CLAUDE_ROW, 200: "  200   100   501 Sun No" }, { 200: { code: "ETIMEDOUT", signal: "SIGTERM" } });
    alive([100, 200]);
    // A cut row read as is would be a shorter identity, which compares as another process.
    expect(psIdentity([100, 200])).toEqual([CLAUDE, null]);
  });

  it("a ps timeout that printed a complete row keeps it", () => {
    psFails(CLAUDE_ROW, { code: "ETIMEDOUT", signal: "SIGTERM" });
    alive([100]);
    expect(psIdentity([100])).toEqual([CLAUDE]);
  });

  it("a pid reused by another process reads with its own start time and parent, so it compares as another process", () => {
    psPerPid({ 100: "  100    77   501 Sun Nov  1 10:30:00 2026 /usr/local/bin/claude\n" });
    expect(psIdentity([100])).toEqual([{ ppid: 77, id: "501 Sun Nov 1 10:30:00 2026 /usr/local/bin/claude" }]);
  });

  it("a row for another pid than the one asked is not taken as its answer", () => {
    ps.mockReturnValue("  101     1   501 Sun Nov  1 09:00:00 2026 /usr/local/bin/claude\n");
    expect(psIdentity([100])).toEqual([undefined]);
  });

  it("a ps that ran keeps its last row even without a final newline", () => {
    ps.mockReturnValue(CLAUDE_ROW.trimEnd());
    expect(psIdentity([100])).toEqual([CLAUDE]);
  });

  it("a pid that kill cannot signal (another user's) counts as gone", () => {
    psFails("", { status: 1 });
    alive([], [300]);
    expect(psIdentity([300])).toEqual([undefined]);
  });

  it("a command with spaces stays whole, its runs of spaces collapsed", () => {
    ps.mockReturnValue("  100     1   501 Sun Nov  1 09:00:00 2026 /Applications/My  App.app/Contents/MacOS/claude\n");
    expect(psIdentity([100])).toEqual([{ ppid: 1, id: "501 Sun Nov 1 09:00:00 2026 /Applications/My App.app/Contents/MacOS/claude" }]);
  });
});

describe("the waiter's walk up to the claude process", () => {
  it("finds the nearest claude ancestor of this user", () => {
    const uid = process.getuid!();
    ps.mockImplementation(((_cmd: string, args: readonly string[]) =>
      Number(args[args.length - 1]) === process.ppid ? `${uid} 4242 /bin/sh\n` : `${uid} 1 /usr/local/bin/claude\n`) as never);
    expect(defaultWaiterProcess.claudePid()).toBe(4242);
  });

  it("a ps that timed out for a pid that still runs throws: an unreadable look, not 'no claude'", () => {
    psFails("", { code: "ETIMEDOUT", signal: "SIGTERM" });
    alive([process.ppid]);
    expect(() => defaultWaiterProcess.claudePid()).toThrow();
  });

  it("a ps that failed for a pid that is gone ends the walk: no claude", () => {
    psFails("", { status: 1 });
    alive([]);
    expect(defaultWaiterProcess.claudePid()).toBeUndefined();
  });
});
