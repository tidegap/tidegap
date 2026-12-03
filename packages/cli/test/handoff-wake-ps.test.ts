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

describe("psIdentity", () => {
  it("reads one row per pid in one ps run; a pid missing from a ps that ran is gone", () => {
    ps.mockReturnValue(CLAUDE_ROW);
    expect(psIdentity([100, 200])).toEqual([CLAUDE, undefined]);
    expect(ps).toHaveBeenCalledTimes(1);
    expect(ps.mock.calls[0]![1]).toEqual(["-o", "pid=,ppid=,uid=,lstart=,comm=", "-p", "100", "-p", "200"]);
  });

  it("ps that exits 1 keeps the rows it printed; a pid it left out is gone when kill says so", () => {
    psFails(CLAUDE_ROW, { status: 1 });
    alive([100]);
    expect(psIdentity([100, 200])).toEqual([CLAUDE, undefined]);
  });

  it("a ps timeout keeps the complete rows; a pid still running whose row was cut off is unknown (null), not gone", () => {
    // Cut off in the middle of the second row.
    psFails(`${CLAUDE_ROW}  200   100   501 Sun No`, { code: "ETIMEDOUT", signal: "SIGTERM" });
    alive([100, 200]);
    // A cut row read as is would be a shorter identity, which compares as another process.
    expect(psIdentity([100, 200])).toEqual([CLAUDE, null]);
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
