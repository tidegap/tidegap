/**
 * The thread that ends a tick process that hangs: what it counts (fake time),
 * and real processes that it ends or leaves, with short limits. Each process
 * is started by the test, and ends by itself after 15 s at most.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { guard, hangCounter, Watchdog } from "../src/run/watchdog.js";

const dist = (file: string) => new URL(`../dist/${file}`, import.meta.url).href;
const SEC = 1_000;
const MIN = 60 * SEC;

const children: ChildProcess[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const gone = new Promise((resolve) => child.once("close", resolve));
    child.kill("SIGKILL");
    await gone;
  }
});

describe("what is a hang", () => {
  /** The thread on fake time; `kills` has the time of each signal. */
  function watched(says = true) {
    vi.useFakeTimers({ now: 0 });
    const beats = new SharedArrayBuffer(4);
    const kills: [number, unknown][] = [];
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => void kills.push([pid, signal]) as never as true);
    const fs = vi.fn((_line: string, said: () => void) => void (says && said()));
    guard({ beats, lookMs: 15 * SEC, looks: 40, stamped: false }, fs);
    return { beat: () => void Atomics.add(new Int32Array(beats), 0, 1), kills, said: () => fs.mock.calls.map(([line]) => line) };
  }

  it("10 minutes without a beat: one line, and a signal to its own process only", () => {
    const w = watched();
    vi.advanceTimersByTime(5 * MIN);
    w.beat();
    vi.advanceTimersByTime(10 * MIN);
    expect(w.kills).toEqual([]);
    vi.advanceTimersByTime(15 * SEC);
    expect(w.kills).toEqual([[process.pid, "SIGKILL"]]);
    expect(w.said()).toEqual(["tick: no pass ended for 10 minutes, so this process hangs and ends itself; the next start goes on with the work\n"]);
  });

  it("a log that takes no byte, which can be the hang itself: the signal comes 1 s later", () => {
    const w = watched(false);
    vi.advanceTimersByTime(10 * MIN);
    expect([w.said().length, w.kills.length]).toEqual([1, 0]);
    vi.advanceTimersByTime(SEC);
    expect(w.kills).toEqual([[process.pid, "SIGKILL"]]);
  });

  it("a sleep gap is no hang: every clock jumps 8 hours, the thread ticks once", () => {
    const w = watched();
    w.beat();
    vi.advanceTimersByTime(5 * MIN);
    vi.setSystemTime(Date.now() + 8 * 60 * MIN);
    vi.advanceTimersByTime(15 * SEC);
    expect(w.kills).toEqual([]);
    w.beat();
    vi.advanceTimersByTime(9 * MIN);
    expect(w.kills).toEqual([]);
  });

  it("a beat between two looks starts the count again", () => {
    let beats = 0;
    const hangs = hangCounter(() => beats, 3);
    expect([hangs(), hangs()]).toEqual([false, false]);
    beats++;
    expect([hangs(), hangs(), hangs(), hangs()]).toEqual([false, false, false, true]);
  });
});

describe("when the thread starts", () => {
  /** A file that is not there: a thread that starts says so at once. */
  const entry = new URL("./no-such-thread.js", import.meta.url);

  it("not for a pass that ends within 5 s, and not for one of an ended tick", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ends = new Watchdog({ entry });
    const stopped = new Watchdog({ entry });
    vi.advanceTimersByTime(4_900);
    ends.beat();
    stopped.stop();
    vi.advanceTimersByTime(MIN);
    stopped.start();
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(warn).not.toHaveBeenCalled();
  });

  it("for a pass that takes longer; when it cannot start, the tick says so and goes on", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dog = new Watchdog({ entry, firstPassMs: 1 });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("a hang of this process will not be seen")), 5_000);
    dog.stop();
  });
});

describe("a real process, with the built thread", () => {
  /** Runs `body` with an armed watchdog `dog`; a hang is 600 ms without a beat. */
  async function run(body: string, firstPassMs = 60_000): Promise<{ signal: NodeJS.Signals | null; code: number | null; out: string[] }> {
    const script = `
      import { Watchdog } from ${JSON.stringify(dist("run/watchdog.js"))};
      const end = Date.now() + 15000;
      const block = () => { while (Date.now() < end); };
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const dog = new Watchdog({ lookMs: 50, hangMs: 600, firstPassMs: ${firstPassMs} });
      ${body}
      dog.stop();
      console.log("ended");`;
    const cwd = mkdtempSync(join(tmpdir(), "tidegap-watchdog-"));
    try {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd, stdio: ["ignore", "pipe", "inherit"], env: { PATH: process.env.PATH, HOME: cwd } });
      children.push(child);
      let out = "";
      child.stdout!.on("data", (c) => (out += c));
      const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (...end) => resolve(end));
      });
      return { code, signal, out: out.split("\n").filter(Boolean) };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  const HANGS = { signal: "SIGKILL", out: [expect.stringContaining("so this process hangs and ends itself")] };

  it("blocks its event loop after a claim: one line, and it ends", async () => {
    expect(await run("dog.beat(); dog.start(); block();")).toMatchObject(HANGS);
  }, 30_000);

  it("a first pass that never returns and claimed nothing: the same", async () => {
    expect(await run("await wait(15000);", 50)).toMatchObject(HANGS);
  }, 30_000);

  it("a ledger that is locked longer than the limit: each failed pass is a beat, and it goes on", async () => {
    expect(await run("dog.start(); for (let i = 0; i < 20; i++) { await wait(100); dog.beat(); }")).toMatchObject({ code: 0, out: ["ended"] });
  }, 30_000);
});
