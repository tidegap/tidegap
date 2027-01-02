import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NonRetryableError,
  ProviderDeferError,
  ProviderRefusalError,
  Scheduler,
  type CarbonReceipt,
  type DispatchOptions,
  type GridFeed,
  type ProviderAdapter,
} from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeAdapter, resetFromText, type ClaudeCodeAdapterOptions } from "../src/providers/claude-code.js";
import { processTable, type ProcessTable } from "../src/run/child-identity.js";
import { resumeSettings } from "../src/session/index.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-claude", "claude");
const FIXTURES = dirname(FAKE);

/** A real `ps`; the default one answers nothing in tests. */
const realExec = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout };
};

let root: string;
let log: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tidegap-cc-adapter-")));
  log = join(root, "log");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function adapter(mode: string, extra: Partial<ClaudeCodeAdapterOptions> = {}): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter({
    binaryPath: FAKE,
    env: { PATH: "/usr/bin:/bin", FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LOG: log },
    scratchRoot: root,
    ...extra,
  });
}

const argv = (): string[] => readFileSync(join(log, "argv"), "utf8").split("\n").slice(0, -1);
const logged = (name: string): string => readFileSync(join(log, name), "utf8");
const scratchDirs = (): string[] => readdirSync(root).filter((n) => n.startsWith("tidegap-claude-"));

/** True while the pid exists (signal 0 only probes). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Polls every 50 ms, up to 5 s, until `pid` is gone: a group dies after the signal lands, not when dispatch rejects. */
async function goneWithin5s(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return !isAlive(pid);
}

/** The error a rejected dispatch throws. */
async function failure(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected the dispatch to fail");
}

describe("ClaudeCodeAdapter", () => {
  it("is ready only with a binary path", () => {
    expect(new ClaudeCodeAdapter({ binaryPath: FAKE }).ready).toBe(true);
    expect(new ClaudeCodeAdapter().ready).toBe(false);
  });

  it("maps a successful run onto the dispatch result", async () => {
    const r = await adapter("success").dispatch("haiku", "Reply OK");
    expect(r.text).toBe("OK");
    expect(r.provider).toBe("claude-code");
    // The modelUsage entry with the most output tokens.
    expect(r.model).toBe("claude-haiku-5-5");
    expect(r.stopReason).toBe("end_turn");
    // Summed over both models; per model, inputTokens + cacheCreationInputTokens (cache reads stay out).
    expect(r.usage).toEqual({ inputTokens: 2091, outputTokens: 6, totalTokens: 2097 });
    expect(r.modelUsage).toEqual([
      { model: "claude-haiku-5-5", inputTokens: 2051, outputTokens: 5 },
      { model: "claude-sonnet-5", inputTokens: 40, outputTokens: 1 },
    ]);
    const raw = r.raw as { session_id: string; total_cost_usd: number };
    expect(raw.session_id).toBe("0b6f2c1e-5d1a-4c0e-9a51-3f7e8d2c4b10");
    expect(raw.total_cost_usd).toBe(0.00042);
  });

  it("sends the prompt on stdin with the read-only web argv", async () => {
    const r = await adapter("success").dispatch("default", "secret prompt text");
    expect(logged("stdin")).toBe("secret prompt text");
    const args = argv();
    expect(args.join("\n")).not.toContain("secret prompt text");
    expect(args).toEqual([
      "-p",
      "--output-format", "json",
      "--tools", "WebSearch,WebFetch",
      "--allowedTools", "WebSearch,WebFetch",
      "--permission-mode", "dontAsk",
      "--max-budget-usd", "1",
      "--safe-mode",
      "--strict-mcp-config",
      "--no-session-persistence",
    ]);
    expect(args).not.toContain("--bare");
    expect(r.tools).toEqual(["WebSearch", "WebFetch"]);
  });

  it("an empty tool set sends --tools \"\" and no --allowedTools", async () => {
    const r = await adapter("success").dispatch("default", "hi", { tools: [] });
    const args = argv();
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).not.toContain("--allowedTools");
    expect(r.tools).toEqual([]);
  });

  it("a per-task tool set wins over the adapter default", async () => {
    const r = await adapter("success", { defaultTools: [] }).dispatch("default", "hi", { tools: ["Read", "Grep"] });
    const args = argv();
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep");
    // File tools are never pre-approved by bare name: that would allow reads anywhere.
    expect(args).not.toContain("--allowedTools");
    expect(r.tools).toEqual(["Read", "Grep"]);
  });

  it("uses the adapter default when the task names no tools", async () => {
    await adapter("success", { defaultTools: ["WebSearch"] }).dispatch("default", "hi");
    const args = argv();
    expect(args[args.indexOf("--tools") + 1]).toBe("WebSearch");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("WebSearch");
  });

  it("refuses a tool outside the allowlist without running claude", async () => {
    const err = await failure(adapter("success").dispatch("default", "hi", { tools: ["WebFetch", "Bash"] }));
    expect(err.message).toContain("Bash");
    expect(err.message).toContain("WebSearch, WebFetch, Read, Grep, Glob");
    expect(existsSync(join(log, "argv"))).toBe(false);
  });

  it("refuses a bad default tool set or a file+web mix without running claude", async () => {
    const bad = await failure(adapter("success", { defaultTools: ["Bash"] }).dispatch("default", "hi"));
    expect(bad.message).toContain("Bash");
    const mixed = await failure(adapter("success").dispatch("default", "hi", { tools: ["Read", "WebFetch"] }));
    expect(mixed.message).toContain("cannot combine a file tool");
    const notArray = await failure(
      adapter("success").dispatch("default", "hi", { tools: "Bash" as unknown as string[] }),
    );
    expect(notArray.message).toContain("must be an array");
    expect(existsSync(join(log, "argv"))).toBe(false);
  });

  it("passes a custom budget cap", async () => {
    await adapter("success", { maxBudgetUsd: 0.25 }).dispatch("default", "hi");
    const args = argv();
    expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.25");
  });

  it("runs in a fresh scratch dir and removes it on success and on failure", async () => {
    await adapter("success").dispatch("default", "hi");
    const cwd = logged("cwd").trim();
    expect(dirname(cwd)).toBe(root);
    expect(cwd.split("/").pop()).toMatch(/^tidegap-claude-/);
    expect(existsSync(cwd)).toBe(false);

    await failure(adapter("logged-out").dispatch("default", "hi"));
    expect(scratchDirs()).toEqual([]);
  });

  it.each([
    ["claude-sonnet-5", true],
    ["haiku", true],
    ["opus[1m]", true],
    ["default", false],
    ["", false],
    ["gpt-6-sol", false],
  ])("model %j passes --model: %s", async (model, passes) => {
    await adapter("success").dispatch(model, "hi");
    const args = argv();
    if (passes) expect(args.slice(args.indexOf("--model"))).toEqual(["--model", model]);
    else expect(args).not.toContain("--model");
  });

  it("sends the system prompt through a file and prior turns on stdin", async () => {
    await adapter("success").dispatch("default", "and now?", {
      system: "You are terse.",
      messages: [
        { role: "user", content: "first question" },
        { role: "assistant", content: "first answer" },
      ],
    });
    const args = argv();
    const file = args[args.indexOf("--system-prompt-file") + 1]!;
    expect(dirname(file)).toBe(logged("cwd").trim());
    expect(logged("system")).toBe("You are terse.");
    const stdin = logged("stdin");
    expect(stdin.indexOf("first question")).toBeLessThan(stdin.indexOf("first answer"));
    expect(stdin.indexOf("first answer")).toBeLessThan(stdin.indexOf("and now?"));
    expect(stdin).toContain("[assistant]");
  });

  it("fails a logged-out run with the login hint and no status", async () => {
    const err = await failure(adapter("logged-out").dispatch("default", "hi"));
    expect(err.message).toContain("Not logged in");
    expect(err.message).toContain("complete /login");
    expect(err).not.toHaveProperty("status");
  });

  describe("usage-limit result: ProviderDeferError (KTD13)", () => {
    const NOW = new Date("2026-10-17T12:00:00.000Z");
    let tz: string | undefined;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
      tz = process.env.TZ;
    });
    afterEach(() => {
      vi.useRealTimers();
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    });
    const resolver = (at: string, exhausted: boolean) => async () => ({ at: new Date(at), exhausted });

    it("an exhausted window: retryAt is the host's reset, named in the message", async () => {
      const err = await failure(
        adapter("limit", { resetTarget: resolver("2026-10-17T18:00:00.000Z", true) }).dispatch("default", "hi"),
      );
      expect(err).toBeInstanceOf(ProviderDeferError);
      expect((err as ProviderDeferError).retryAt.toISOString()).toBe("2026-10-17T18:00:00.000Z");
      expect(err.message).toMatch(/^claude-code: .*usage limit reached.*deferred until 2026-10-17T18:00:00.000Z/);
      expect(err).not.toHaveProperty("status");
    });

    it("nothing exhausted: the text's 7pm (Europe/Kyiv) wins over the host's reset", async () => {
      const err = (await failure(
        adapter("limit", { resetTarget: resolver("2026-10-17T16:30:00.000Z", false) }).dispatch("default", "hi"),
      )) as ProviderDeferError;
      expect(err.retryAt.toISOString()).toBe("2026-10-17T16:00:00.000Z");
    });

    it("the scoped window of the task's model is passed through the resolver", async () => {
      const seen: string[] = [];
      const err = (await failure(
        adapter("limit", {
          resetTarget: async (model) => (seen.push(model), { at: new Date("2026-10-19T18:00:00.000Z"), exhausted: model === "fable" }),
        }).dispatch("fable", "hi"),
      )) as ProviderDeferError;
      expect(seen).toEqual(["fable"]);
      expect(err.retryAt.toISOString()).toBe("2026-10-19T18:00:00.000Z");
    });

    it.each(["UTC", "America/Los_Angeles"])("no target: the text's zone is used under TZ=%s", async (zone) => {
      process.env.TZ = zone;
      const err = (await failure(adapter("limit", { resetTarget: async () => undefined }).dispatch("default", "hi"))) as ProviderDeferError;
      expect(err.retryAt.toISOString()).toBe("2026-10-17T16:00:00.000Z");
    });

    it("the epoch form", async () => {
      const err = (await failure(adapter("limit-epoch").dispatch("default", "hi"))) as ProviderDeferError;
      expect(err.retryAt.toISOString()).toBe("2026-10-17T16:00:00.000Z");
    });

    it.each([
      ["UTC", "2026-10-17T19:00:00.000Z"],
      ["Asia/Kolkata", "2026-10-17T13:30:00.000Z"],
    ])("a time with no zone is read in this machine's zone (TZ=%s)", (zone, want) => {
      process.env.TZ = zone;
      expect(resetFromText("5-hour limit reached \u2219 resets 7pm", NOW)?.toISOString()).toBe(want);
    });

    it.each([
      ["resets 9am", "2026-10-18T09:00:00.000Z"],
      ["resets 12am", "2026-10-18T00:00:00.000Z"],
      ["resets 12pm", "2026-10-18T12:00:00.000Z"],
      ["resets 7:30pm (Europe/Kyiv)", "2026-10-17T16:30:00.000Z"],
      ["resets 7pm (Not/AZone)", undefined],
      ["resets 13pm", undefined],
    ])("resetFromText(%j) under TZ=UTC", (text, want) => {
      process.env.TZ = "UTC";
      expect(resetFromText(`Claude usage limit reached. ${text}`, NOW)?.toISOString()).toBe(want);
    });

    describe("a reset text with a date (KTD9)", () => {
      const KYIV_10AM = new Date("2026-10-17T07:00:00.000Z");
      it.each([
        ["weekly limit reached \u2219 resets Oct 20, 9am (Europe/Kyiv)", KYIV_10AM, "2026-10-20T06:00:00.000Z"],
        ["weekly limit reached \u2219 resets October 20 at 9:30pm (Europe/Kyiv)", KYIV_10AM, "2026-10-20T18:30:00.000Z"],
        ["resets Oct 17, 11am (Europe/Kyiv)", KYIV_10AM, "2026-10-17T08:00:00.000Z"],
        ["resets Jan 2, 9am", new Date("2026-12-30T12:00:00.000Z"), "2027-01-02T09:00:00.000Z"],
        ["resets Oct 26, 9am (Europe/Kyiv)", KYIV_10AM, undefined],
        ["resets Oct 16, 9am (Europe/Kyiv)", KYIV_10AM, undefined],
        ["resets Feb 30, 9am", KYIV_10AM, undefined],
        ["resets Oct 9am", KYIV_10AM, undefined],
        ["resets Oct 20, 9am (Not/AZone)", KYIV_10AM, undefined],
        // Across the EU DST end (2026-10-25): Kyiv is UTC+2 on Oct 26.
        ["resets Oct 26, 9am (Europe/Kyiv)", new Date("2026-10-23T07:00:00.000Z"), "2026-10-26T07:00:00.000Z"],
        // The zone's year, not UTC's: Jan 1 in Kyiv while UTC is still on Dec 31, and the reverse in Los Angeles.
        ["resets Jan 2, 9am (Europe/Kyiv)", new Date("2026-12-31T22:30:00.000Z"), "2027-01-02T07:00:00.000Z"],
        ["resets Jan 2, 9am (America/Los_Angeles)", new Date("2027-01-01T00:30:00.000Z"), "2027-01-02T17:00:00.000Z"],
        ["resets Oct 20, 12am", KYIV_10AM, "2026-10-20T00:00:00.000Z"],
        ["resets Oct 20, 12pm", KYIV_10AM, "2026-10-20T12:00:00.000Z"],
        ["resets September 20, 9am", new Date("2026-09-17T07:00:00.000Z"), "2026-09-20T09:00:00.000Z"],
        ["resets Feb 29, 9am", new Date("2028-02-25T07:00:00.000Z"), "2028-02-29T09:00:00.000Z"],
        ["resets Feb 29, 9am", new Date("2027-02-25T07:00:00.000Z"), undefined],
        // A 24-hour time and a month name in another language are not read.
        ["resets Oct 20, 21:00", KYIV_10AM, undefined],
        ["resets okt 20, 9am", KYIV_10AM, undefined],
      ])("resetFromText(%j) under TZ=UTC", (text, now, want) => {
        process.env.TZ = "UTC";
        expect(resetFromText(text, now)?.toISOString()).toBe(want);
      });

      it("a date with no zone is read in this machine's zone", () => {
        process.env.TZ = "Asia/Kolkata";
        expect(resetFromText("weekly limit reached \u2219 resets Oct 20, 9am", NOW)?.toISOString()).toBe("2026-10-20T03:30:00.000Z");
      });
    });

    it("unparseable text and no target: now + 60 min", async () => {
      const err = (await failure(adapter("limit-bare").dispatch("default", "hi"))) as ProviderDeferError;
      expect(err.retryAt.toISOString()).toBe("2026-10-17T13:00:00.000Z");
    });

    it("a host reset that has passed is ignored: the text's time wins", async () => {
      const err = (await failure(
        adapter("limit", { resetTarget: resolver("2026-10-17T11:00:00.000Z", true) }).dispatch("default", "hi"),
      )) as ProviderDeferError;
      expect(err.retryAt.toISOString()).toBe("2026-10-17T16:00:00.000Z");
    });

    it("a time 1 min ahead is raised to now + 5 min", async () => {
      const err = (await failure(
        adapter("limit", { resetTarget: resolver("2026-10-17T12:01:00.000Z", true) }).dispatch("default", "hi"),
      )) as ProviderDeferError;
      expect(err.retryAt.toISOString()).toBe("2026-10-17T12:05:00.000Z");
    });

    it("a logged-out result still fails (no defer)", async () => {
      const err = await failure(adapter("logged-out", { resetTarget: resolver("2026-10-17T18:00:00.000Z", true) }).dispatch("default", "hi"));
      expect(err).not.toBeInstanceOf(ProviderDeferError);
    });
  });

  it("fails an exhausted budget with the subtype", async () => {
    const err = await failure(adapter("budget").dispatch("default", "hi"));
    expect(err.message).toContain("error_max_budget_usd");
    expect(err.message).toContain("budget_exhausted");
  });

  it("fails a non-JSON exit with the exit code and the stderr tail", async () => {
    const err = await failure(adapter("garbage").dispatch("default", "hi"));
    expect(err.message).toContain("exit 2");
    expect(err.message).toContain("boom");
  });

  it("an answer over 32 MiB: the run is stopped and fails for good with the limit; the run beside it goes on", async () => {
    const [flood, other] = await Promise.all([
      failure(adapter("flood", { env: { PATH: "/usr/bin:/bin", FAKE_CLAUDE_MODE: "flood", FAKE_CLAUDE_BYTES: String(64 * 1024 * 1024) } }).dispatch("haiku", "x")),
      adapter("success").dispatch("haiku", "y"),
    ]);
    expect(flood).toBeInstanceOf(NonRetryableError);
    expect(flood.message).toContain("claude-code: stopped: it printed more than 32 MiB");
    // The scheduler keeps the run's entry for what is left of it only when the error names the stop.
    expect((flood as NonRetryableError).details).toMatchObject({ stopped_by: "output_limit" });
    expect(other.text).toBe("OK");
  });

  it("fails a missing binary with the install hint", async () => {
    const err = await failure(
      adapter("success", { binaryPath: join(root, "no-such-claude") }).dispatch("default", "hi"),
    );
    expect(err.message).toContain("TIDEGAP_CLAUDE_BIN");
    expect(err.message).toContain("install Claude Code");
    expect(err).not.toHaveProperty("code");
    expect(scratchDirs()).toEqual([]);
  });

  it("fails without a binary path", async () => {
    const err = await failure(new ClaudeCodeAdapter().dispatch("default", "hi"));
    expect(err.message).toContain("TIDEGAP_CLAUDE_BIN");
  });

  it("times out, kills the child and cleans up", async () => {
    // The time limit leaves a slow runner the slack to start the fake and write its pid file.
    const err = await failure(adapter("sleep", { timeoutMs: 2000 }).dispatch("default", "hi"));
    expect(err.message).toContain("timed out");
    // The cap is named in the details (KTD14); no caller reads the text for it.
    expect((err as Error & { details?: unknown }).details).toEqual({ stopped_by: "llm_timeout" });
    expect(err.message).toContain("no stderr");
    expect(err.message).toContain("(scratch, removed)");
    // A silent run gets the privacy-prompt hint on its first line, which notifications show.
    // The second line is the full next step.
    if (process.platform === "darwin") {
      const [first, next] = err.message.split("\n");
      expect(first).toContain("Files & Folders");
      expect(next).toMatch(/^System Settings › Privacy & Security › Files & Folders: allow .*node/);
    }
    const pid = Number(logged("pid").trim());
    expect(pid).toBeGreaterThan(1);
    expect(await goneWithin5s(pid)).toBe(true);
    expect(scratchDirs()).toEqual([]);
  }, 10_000);

  it("reports the cwd and the last 20 stderr lines on timeout", async () => {
    const err = await failure(adapter("stall", { timeoutMs: 3000 }).dispatch("default", "hi"));
    expect(err.message).toContain("timed out after 3s");
    expect(err.message).toContain(`cwd ${logged("cwd").trim()} (scratch, removed)`);
    expect(err.message).toContain("stall line 6\nstall line 7");
    expect(err.message).toContain("stall line 25");
    expect(err.message).not.toContain("stall line 5\n");
    // The hint is for a run that printed nothing.
    expect(err.message).not.toContain("Files & Folders");
  });

  it("caps the stderr tail of a timeout at 2000 characters", async () => {
    const err = await failure(adapter("stall-long", { timeoutMs: 3000 }).dispatch("default", "hi"));
    const tail = err.message.split("stderr tail:\n")[1] ?? "";
    expect(tail).toMatch(/^x+$/);
    expect(tail.length).toBe(2000);
  });

  it("on timeout, also kills what the child started", async () => {
    // The timeout leaves slack for a slow runner to start the shell and its
    // grandchild; a pid file that is missing or half-written must not read as 0
    // (kill(0, 0) signals our own group and always succeeds).
    const err = await failure(adapter("group", { timeoutMs: 2000 }).dispatch("default", "hi"));
    expect(err.message).toContain("timed out");
    const grandchild = Number(logged("grandchild").trim());
    expect(grandchild).toBeGreaterThan(1);
    expect(await goneWithin5s(grandchild)).toBe(true);
    expect(scratchDirs()).toEqual([]);
  }, 10_000);

  it("a time limit above the setTimeout maximum does not fire at once", async () => {
    // The fake answers after a short delay: an unclamped timer (2^31 ms) fires after 1 ms and times the run out.
    const slow = join(root, "slow-claude");
    writeFileSync(slow, `#!/bin/sh\nsleep 0.2\nexec "${FAKE}" "$@"\n`);
    chmodSync(slow, 0o755);
    const r = await adapter("success", { binaryPath: slow, timeoutMs: 2 ** 31 }).dispatch("default", "hi");
    expect(r.text).toBe("OK");
  });

  /** The delays of the timers set while `run` runs. */
  async function timerDelays(run: () => Promise<unknown>): Promise<number[]> {
    const spy = vi.spyOn(globalThis, "setTimeout");
    try {
      await run();
      return spy.mock.calls.map((c) => Number(c[1] ?? 0));
    } finally {
      spy.mockRestore();
    }
  }

  it("a call with no time limit named gets the 30-minute claude-code default; none sets no timer", async () => {
    expect(await timerDelays(() => adapter("success").dispatch("default", "hi"))).toContain(30 * 60_000);
    const delays = await timerDelays(() => adapter("success").dispatch("default", "hi", { timeoutMs: "none" }));
    expect(delays.some((d) => d >= 60_000)).toBe(false);
    const fromOptions = await timerDelays(() => adapter("success", { timeoutMs: "none" }).dispatch("default", "hi", { timeoutMs: 45 * 60_000 }));
    expect(fromOptions).toContain(45 * 60_000);
  });

  describe("a cancel stops the run (the dispatch signal)", () => {
    /** Polls every 50 ms, up to 8 s, until `file` holds a complete pid line; the pid, or 0. */
    async function pidLine(file: string): Promise<number> {
      const read = () => (existsSync(file) ? Number(/^(\d+)\n/.exec(readFileSync(file, "utf8"))?.[1] ?? 0) : 0);
      for (let i = 0; i < 160 && !read(); i++) await new Promise((r) => setTimeout(r, 50));
      return read();
    }

    it("an abort stops claude and what it started, and the dispatch rejects as cancelled", async () => {
      const stop = new AbortController();
      const run = failure(adapter("group", { timeoutMs: 60_000 }).dispatch("default", "hi", { signal: stop.signal }));
      const grandchild = await pidLine(join(log, "grandchild"));
      const shell = await pidLine(join(log, "pid"));
      expect(grandchild).toBeGreaterThan(1);
      expect(shell).toBeGreaterThan(1);
      stop.abort();
      const err = await run;
      expect(err).toBeInstanceOf(NonRetryableError);
      expect(err.message).toBe("claude-code: stopped: the task was cancelled");
      expect(await goneWithin5s(grandchild)).toBe(true);
      expect(await goneWithin5s(shell)).toBe(true);
      expect(scratchDirs()).toEqual([]);
    }, 15_000);

    describe("a process of claude that ignores the stop, once claude has ended", () => {
      /** The process of `claude` that is left; it ends by itself after 60 s at most. */
      let helper = 0;
      beforeEach(() => {
        helper = 0;
      });
      afterEach(() => {
        if (helper > 1 && isAlive(helper)) process.kill(helper, "SIGKILL");
      });
      /** Stops a run whose `claude` ends on SIGTERM and whose helper does not; `pipes`: the helper holds its output open. */
      async function stopWithHelper(table: (real: ProcessTable | null, read: number) => ProcessTable | null, pipes = false): Promise<number> {
        const binaryPath = join(root, "stubborn");
        writeFileSync(
          binaryPath,
          `#!/bin/sh\n(trap '' TERM; i=0; while [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done) </dev/null ${pipes ? "" : ">/dev/null 2>&1 "}&\nmkdir -p "${log}"; echo $! > "${join(log, "grandchild")}"\nwait\n`,
        );
        chmodSync(binaryPath, 0o755);
        const stop = new AbortController();
        let reads = 0;
        const run = failure(
          adapter("success", { binaryPath, timeoutMs: 60_000, processTable: () => table(processTable(realExec), ++reads) }).dispatch("default", "hi", { signal: stop.signal }),
        );
        helper = await pidLine(join(log, "grandchild"));
        expect(helper).toBeGreaterThan(1);
        const from = Date.now();
        stop.abort();
        expect((await run).message).toBe("claude-code: stopped: the task was cancelled");
        expect(Date.now() - from).toBeGreaterThan(4_000);
        return reads;
      }
      /** The same table after every id was given to a later process. */
      const reused = (table: ProcessTable | null) => new Map([...table!].map(([pid, row]) => [pid, { ...row, start: "darwin:2100-01-01T00:00:00.000Z" }]));

      it("gets SIGKILL before the run settles", async () => {
        expect(await stopWithHelper((real) => real)).toBe(2);
        expect(await goneWithin5s(helper)).toBe(true);
      }, 30_000);

      it.each([
        ["its group id belongs to other processes", (real: ProcessTable | null, read: number) => (read === 1 ? real : reused(real)), false],
        ["its group id belongs to other processes, and something holds the pipes", (real: ProcessTable | null, read: number) => (read === 1 ? real : reused(real)), true],
        ["the processes cannot be read", () => null, false],
      ])("gets no SIGKILL when %s; the run settles", async (_name, table, pipes) => {
        await stopWithHelper(table, pipes);
        expect(isAlive(helper)).toBe(true);
      }, 30_000);

      it.each(["the time limit", "a cancel"])("gets no signal when claude ended before the stop (%s) and its helper holds the pipes; the run ends", async (kind) => {
        const binaryPath = join(root, "early");
        writeFileSync(
          binaryPath,
          `#!/bin/sh\n(i=0; while [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done) </dev/null &\nmkdir -p "${log}"; echo $! > "${join(log, "grandchild")}"; echo $$ > "${join(log, "leader")}"\n`,
        );
        chmodSync(binaryPath, 0o755);
        const stop = new AbortController();
        const kill = vi.spyOn(process, "kill");
        try {
          const run = failure(adapter("success", { binaryPath, timeoutMs: kind === "a cancel" ? 60_000 : 2_000, processTable: () => processTable(realExec) }).dispatch("default", "hi", { signal: stop.signal }));
          helper = await pidLine(join(log, "grandchild"));
          const leader = await pidLine(join(log, "leader"));
          expect(await goneWithin5s(leader)).toBe(true);
          if (kind === "a cancel") stop.abort();
          expect((await run).message).toContain(kind === "a cancel" ? "the task was cancelled" : "timed out");
          expect(kill.mock.calls.filter(([pid, signal]) => pid === -leader && signal !== 0)).toEqual([]);
          expect(isAlive(helper)).toBe(true);
        } finally {
          kill.mockRestore();
        }
      }, 30_000);
    });

    it("a run whose signal is already aborted does not start claude", async () => {
      const stop = new AbortController();
      stop.abort();
      const err = await failure(adapter("success").dispatch("default", "hi", { signal: stop.signal }));
      expect(err.message).toBe("claude-code: stopped: the task was cancelled");
      expect(existsSync(join(log, "pid"))).toBe(false);
    });
  });

  describe("the process exit kills a live run's group (KD3)", () => {
    /** Polls every 50 ms, up to 5 s, until `file` exists; returns the pid it holds. */
    async function pidIn(file: string): Promise<number> {
      for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
      return Number(readFileSync(file, "utf8").trim());
    }

    /** A run of the fake in `group` mode (it starts a background child) with its own log dir. */
    function groupRun(name: string) {
      const dir = join(root, name);
      const run = failure(
        adapter("group", { env: { PATH: "/usr/bin:/bin", FAKE_CLAUDE_MODE: "group", FAKE_CLAUDE_LOG: dir } }).dispatch("default", "hi"),
      );
      return { run, grandchild: () => pidIn(join(dir, "grandchild")), shell: () => Number(readFileSync(join(dir, "pid"), "utf8").trim()) };
    }

    it("calling the exit listeners of two live runs sends SIGKILL to both groups; a settled run leaves none behind", async () => {
      const before = new Set(process.listeners("exit"));
      const a = groupRun("a");
      const b = groupRun("b");
      try {
        const pids = [await a.grandchild(), a.shell(), await b.grandchild(), b.shell()];
        for (const pid of pids) expect(pid).toBeGreaterThan(1);
        const added = process.listeners("exit").filter((l) => !before.has(l));
        expect(added).toHaveLength(2);
        for (const l of added) (l as (code: number) => void)(0);
        for (const pid of pids) expect(await goneWithin5s(pid)).toBe(true);
      } finally {
        // A failed check or pid wait must not leave the groups running.
        for (const run of [a, b]) {
          try {
            const pid = run.shell();
            if (pid > 1) process.kill(-pid, "SIGKILL");
          } catch {
            /* no pid file, or gone */
          }
        }
      }
      await a.run;
      await b.run;
      expect(process.listeners("exit")).toEqual([...before]);
    }, 15_000);

    it("a run that settles leaves no exit listener behind", async () => {
      const before = process.listenerCount("exit");
      await adapter("success").dispatch("default", "hi");
      expect(process.listenerCount("exit")).toBe(before);
    });
  });

  it("throws ProviderRefusalError on a refusal", async () => {
    const err = await failure(adapter("refusal").dispatch("haiku", "hi"));
    expect(err).toBeInstanceOf(ProviderRefusalError);
    expect((err as ProviderRefusalError).provider).toBe("claude-code");
  });

  it("bills a single-model run with that model's own tokens (K4)", async () => {
    const r = await adapter("single-model").dispatch("sonnet", "hi");
    expect(r.model).toBe("claude-sonnet-5");
    expect(r.usage).toEqual({ inputTokens: 12012, outputTokens: 30, totalTokens: 12042 });
    expect(r.modelUsage).toEqual([{ model: "claude-sonnet-5", inputTokens: 12012, outputTokens: 30 }]);
  });

  it("reports each model of a two-model run (haiku subagent + opus) and sums the usage", async () => {
    const r = await adapter("two-models").dispatch("opus", "hi");
    // The dominant model: the most output tokens.
    expect(r.model).toBe("claude-opus-5-5");
    // Per model: inputTokens + cacheCreationInputTokens, not the top-level usage.
    expect(r.modelUsage).toEqual([
      { model: "claude-opus-5-5", inputTokens: 4030, outputTokens: 900 },
      { model: "claude-haiku-5-5", inputTokens: 500, outputTokens: 120 },
    ]);
    expect(r.usage).toEqual({ inputTokens: 4530, outputTokens: 1020, totalTokens: 5550 });
  });

  it("an absent or non-number count is unreported: the entry stays without it and the usage sums the reported counts", async () => {
    // haiku reports no output; opus reports input "many". An unreported output counts as 0 for the order.
    const r = await adapter("partial-counts").dispatch("sonnet", "hi");
    expect(r.model).toBe("claude-sonnet-5");
    expect(r.modelUsage).toStrictEqual([
      { model: "claude-sonnet-5", inputTokens: 250, outputTokens: 40 },
      { model: "claude-opus-5-5", outputTokens: 7 },
      { model: "claude-haiku-5-5", inputTokens: 30 },
    ]);
    expect(r.usage).toEqual({ inputTokens: 280, outputTokens: 47, totalTokens: 327 });
  });

  describe("an input part that is not a count (KTD3, KTD4)", () => {
    /** A `claude` that prints `reply` (a fixture name or a JSON object). */
    function replying(reply: string | object): ClaudeCodeAdapter {
      const file = typeof reply === "string" ? join(FIXTURES, reply) : join(root, "reply.json");
      if (typeof reply !== "string") writeFileSync(file, JSON.stringify(reply));
      const bin = join(root, "reply-claude");
      writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\ncat "${file}"\n`);
      chmodSync(bin, 0o755);
      return adapter("success", { binaryPath: bin });
    }

    /** A feed at one intensity every hour. */
    const flatFeed = (intensity: number): GridFeed => ({
      source: "mock",
      async fetchForecast(region) {
        const now = Date.now();
        return {
          region,
          source: "mock",
          generatedAt: new Date(now).toISOString(),
          entries: Array.from({ length: 6 }, (_, h) => ({
            datetime: new Date(now + h * 3_600_000).toISOString(),
            carbonIntensityGCo2PerKwh: intensity,
            band: "clean" as const,
          })),
        };
      },
    });

    /** The receipt of one run of `a` through the core scheduler. */
    async function receiptOf(a: ProviderAdapter, intensity = 300): Promise<CarbonReceipt> {
      const s = new Scheduler({ feed: flatFeed(intensity), signing: false });
      try {
        const rec = await s.enqueueProviderCall(
          { type: "provider_call", provider: "claude-code", model: "sonnet", prompt: "hi" },
          { deadline: new Date(Date.now() + 3_600_000), region: "FR" },
        );
        expect((await s.expediteTask(rec.taskId, { "claude-code": a })).status).toBe("completed");
        return s.getTask(rec.taskId)!.receipt!;
      } finally {
        s.shutdown();
      }
    }

    it("modelUsage: a null cache-write part leaves the input out and passes the fresh input as partialInputTokens (AE2)", async () => {
      const a = replying("partial-input.json");
      const r = await a.dispatch("sonnet", "hi");
      expect(r.model).toBe("claude-sonnet-5");
      expect(r.modelUsage).toStrictEqual([
        { model: "claude-sonnet-5", outputTokens: 400, partialInputTokens: 90000 },
        { model: "claude-haiku-5-5", inputTokens: 300, outputTokens: 60 },
      ]);
      // Two billed entries: the usage sums the reported counts and carries no partial input.
      expect(r.usage).toStrictEqual({ inputTokens: 300, outputTokens: 460, totalTokens: 760 });
      const receipt = await receiptOf(a);
      // sonnet's input is billed at 90000: (90000 x 0.001 + 400 x 0.005) Wh x 1.15 / 1000 x 300.
      expect(receipt.models?.[0]).toStrictEqual({
        model: "claude-sonnet-5",
        outputTokens: 400,
        carbonGCo2: 31.74,
        energySource: "estimated",
        energyResolution: "exact",
      });
      expect(receipt.actualCarbonGCo2).toBe(31.8);
      expect(receipt.tokenCounts).toBe("partial");
    });

    it("top-level usage: a null cache-write part is no longer counted as 0; the input is billed at the typical count", async () => {
      const a = replying("partial-usage.json");
      const r = await a.dispatch("sonnet", "hi");
      expect(r.modelUsage).toBeUndefined();
      expect(r.usage?.inputTokens).toBeUndefined();
      expect(r.usage?.partialInputTokens).toBe(4);
      expect(r.usage?.outputTokens).toBe(50);
      expect(r.usage?.totalTokens).toBeUndefined();
      const receipt = await receiptOf(a);
      expect(receipt.tokenCounts).toBe("partial");
      expect(receipt.totalTokens).toBeUndefined();
      // Billed as 500 input tokens and 50 output tokens.
      const typical = await receiptOf(
        replying({ type: "result", subtype: "success", is_error: false, result: "Done.", usage: { input_tokens: 500, output_tokens: 50 } }),
      );
      expect(typical.tokenCounts).toBeUndefined();
      expect(receipt.actualCarbonGCo2).toBe(typical.actualCarbonGCo2);
    });

    it("an input part that is a string acts as null, on both paths", async () => {
      const multi = await replying({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        modelUsage: {
          "claude-sonnet-5": { inputTokens: "lots", cacheCreationInputTokens: 50, outputTokens: 40 },
          "claude-haiku-5-5": { inputTokens: 30, outputTokens: 5 },
        },
      }).dispatch("sonnet", "hi");
      expect(multi.modelUsage).toStrictEqual([
        { model: "claude-sonnet-5", outputTokens: 40, partialInputTokens: 50 },
        { model: "claude-haiku-5-5", inputTokens: 30, outputTokens: 5 },
      ]);
      const top = await replying({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        usage: { input_tokens: 10, cache_creation_input_tokens: "x", output_tokens: 3 },
      }).dispatch("sonnet", "hi");
      expect(top.usage?.inputTokens).toBeUndefined();
      expect(top.usage?.partialInputTokens).toBe(10);
    });

    it("one billed entry with a partial input passes it on the single-model path", async () => {
      const r = await replying({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        modelUsage: {
          "claude-sonnet-5": { inputTokens: 700, cacheCreationInputTokens: null, outputTokens: 20 },
          "claude-haiku-5-5": { inputTokens: 0, outputTokens: 0 },
        },
      }).dispatch("sonnet", "hi");
      expect(r.usage?.inputTokens).toBeUndefined();
      expect(r.usage?.partialInputTokens).toBe(700);
      expect(r.usage?.outputTokens).toBe(20);
    });

    it("no input part that is a count: no partial input", async () => {
      const r = await replying({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        usage: { input_tokens: null, cache_creation_input_tokens: -1, output_tokens: 3 },
      }).dispatch("sonnet", "hi");
      expect(r.usage?.inputTokens).toBeUndefined();
      expect(r.usage && "partialInputTokens" in r.usage).toBe(false);
    });
  });

  it("names a billed model: an entry that reports both counts as 0 sorts last and a negative count is unreported", async () => {
    // haiku (cache reads only) sorts before sonnet by id and ties on 0 output;
    // opus has the most output and a negative input count.
    const r = await adapter("zero-tokens").dispatch("sonnet", "hi");
    expect(r.model).toBe("claude-opus-5-5");
    expect(r.modelUsage).toStrictEqual([
      { model: "claude-opus-5-5", outputTokens: 60 },
      { model: "claude-sonnet-5", inputTokens: 500, outputTokens: 0 },
      { model: "claude-haiku-5-5", inputTokens: 0, outputTokens: 0 },
    ]);
    expect(r.usage).toEqual({ inputTokens: 500, outputTokens: 60, totalTokens: 560 });
  });

  it("an entry that reports both counts as 0 does not turn the billed entry's unreported count into 0", async () => {
    // One billed entry: the run takes the single-model path, which bills an absent usage count at the typical count.
    const reply = join(root, "reply.json");
    writeFileSync(
      reply,
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        stop_reason: "end_turn",
        session_id: "s-one-billed",
        usage: { input_tokens: 500, output_tokens: 0 },
        modelUsage: {
          "claude-haiku-5-5": { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 900 },
          "claude-sonnet-5": { inputTokens: 500 },
        },
      }),
    );
    const bin = join(root, "one-billed-claude");
    writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\ncat "${reply}"\n`);
    chmodSync(bin, 0o755);
    const r = await adapter("success", { binaryPath: bin }).dispatch("sonnet", "hi");
    expect(r.model).toBe("claude-sonnet-5");
    expect(r.modelUsage).toStrictEqual([
      { model: "claude-sonnet-5", inputTokens: 500 },
      { model: "claude-haiku-5-5", inputTokens: 0, outputTokens: 0 },
    ]);
    expect(r.usage).toEqual({ inputTokens: 500, outputTokens: undefined, totalTokens: undefined });
  });

  it("every entry reports both counts as 0: the usage sums every entry and the model is the first id", async () => {
    // No entry is billed, so the run takes the single-model path with 0 tokens, as before the unreported rule.
    const reply = join(root, "reply.json");
    writeFileSync(
      reply,
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        stop_reason: "end_turn",
        session_id: "s-all-zero",
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {
          "claude-sonnet-5": { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0 },
          "claude-haiku-5-5": { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 900 },
        },
      }),
    );
    const bin = join(root, "all-zero-claude");
    writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\ncat "${reply}"\n`);
    chmodSync(bin, 0o755);
    const r = await adapter("success", { binaryPath: bin }).dispatch("sonnet", "hi");
    expect(r.model).toBe("claude-haiku-5-5");
    expect(r.modelUsage).toStrictEqual([
      { model: "claude-haiku-5-5", inputTokens: 0, outputTokens: 0 },
      { model: "claude-sonnet-5", inputTokens: 0, outputTokens: 0 },
    ]);
    expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  });

  it("without modelUsage, bills the top-level usage under the requested model (K4)", async () => {
    const r = await adapter("no-model-usage").dispatch("haiku", "hi");
    expect(r.model).toBe("haiku");
    expect(r.usage).toEqual({ inputTokens: 107, outputTokens: 9, totalTokens: 116 });
    expect(r.modelUsage).toBeUndefined();
  });

  it("falls back to the requested model when modelUsage is empty", async () => {
    expect((await adapter("empty-usage").dispatch("haiku", "hi")).model).toBe("haiku");
    expect((await adapter("empty-usage").dispatch("default", "hi")).model).toBe("claude-code");
  });

  it("rejects a prompt over 10 MB before spawning", async () => {
    const err = await failure(adapter("success").dispatch("default", "x".repeat(10 * 1024 * 1024 + 1)));
    expect(err.message).toContain("10 MB");
    expect(existsSync(log)).toBe(false);
    expect(scratchDirs()).toEqual([]);
  });
});

describe("ClaudeCodeAdapter with an origin session (KTD6-KTD11)", () => {
  const ORIGIN_ID = "11111111-2222-4333-8444-555555555555";
  const FORK_ID = "f1a2b3c4-5d6e-4f70-8a9b-0c1d2e3f4a5b";
  const TRANSCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "transcripts");
  let app: string;

  beforeEach(() => {
    app = join(root, "app");
    mkdirSync(app);
  });

  const origin = (over: Partial<NonNullable<DispatchOptions["origin"]>> = {}) => ({
    sessionId: ORIGIN_ID,
    cwd: app,
    agent: "claude-code" as const,
    transcriptPath: join(TRANSCRIPTS, "small.jsonl"),
    ...over,
  });
  const nth = (name: string, n: number) => readFileSync(join(log, `${name}.${n}`), "utf8");
  const calls = () => Number(logged("calls").trim());
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it("forks the session in its directory with read-only file tools scoped there", async () => {
    const r = await adapter("success").dispatch("default", "quote the word", { origin: origin() });
    const args = argv();
    expect(args).toEqual([
      "-p",
      "--output-format", "json",
      "--tools", "Read,Grep,Glob",
      "--allowedTools", `Read(/${app}/**)`,
      "--permission-mode", "dontAsk",
      "--max-budget-usd", "3",
      "--safe-mode",
      "--strict-mcp-config",
      "--resume", ORIGIN_ID,
      "--fork-session",
    ]);
    expect(args).not.toContain("--no-session-persistence");
    expect(args).not.toContain("--bare");
    expect(args.join("\n")).not.toContain("quote the word");
    expect(logged("stdin")).toBe("quote the word");
    expect(logged("cwd").trim()).toBe(app);
    expect(scratchDirs()).toEqual([]);
    expect(r.session).toEqual({ mode: "fork", sessionId: FORK_ID, originSessionId: ORIGIN_ID, contextTokens: 12_000 });
    expect(r.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(r.text).toBe("The unique word is heron-42.");
    expect(r.model).toBe("claude-sonnet-5");
    expect(r.usage).toEqual({ inputTokens: 12_012, outputTokens: 30, totalTokens: 12_042 });
  });

  it("a fork with a system prompt removes its scratch dir", async () => {
    await adapter("success").dispatch("default", "hi", { origin: origin(), system: "be brief" });
    expect(logged("system")).toBe("be brief");
    expect(logged("cwd").trim()).toBe(app);
    expect(scratchDirs()).toEqual([]);
  });

  it("AE3: a session above the cap runs fresh in its directory with the header", async () => {
    const r = await adapter("success").dispatch("default", "quote the word", {
      origin: origin({ transcriptPath: join(TRANSCRIPTS, "large.jsonl") }),
    });
    const args = argv();
    expect(args).not.toContain("--resume");
    expect(after(args, "--tools")).toBe("Read,Grep,Glob");
    expect(after(args, "--max-budget-usd")).toBe("1");
    expect(args).toContain("--no-session-persistence");
    const stdin = logged("stdin");
    expect(stdin.startsWith(`This task was queued from a Claude Code session in ${app}.`)).toBe(true);
    expect(stdin).toContain("session too large (about 620k tokens)");
    expect(stdin.endsWith("quote the word")).toBe(true);
    expect(logged("cwd").trim()).toBe(app);
    expect(r.session).toEqual({
      mode: "fresh",
      reason: "too-large",
      sessionId: "0b6f2c1e-5d1a-4c0e-9a51-3f7e8d2c4b10",
      originSessionId: ORIGIN_ID,
      contextTokens: 620_000,
    });
  });

  it("AE4: web tools run fresh in a scratch dir", async () => {
    const r = await adapter("success").dispatch("default", "search", { origin: origin(), tools: ["WebSearch", "WebFetch"] });
    const args = argv();
    expect(args).not.toContain("--resume");
    expect(after(args, "--allowedTools")).toBe("WebSearch,WebFetch");
    expect(dirname(logged("cwd").trim())).toBe(root);
    expect(logged("stdin")).toContain("reason: web tools");
    expect(r.session).toMatchObject({ mode: "fresh", reason: "web-tools" });
    expect(scratchDirs()).toEqual([]);
  });

  it.each([
    ["in the JSON result", "dead0000-0000-4000-8000-000000000000"],
    ["on stderr with no JSON", "0de00000-0000-4000-8000-000000000000"],
  ])("No conversation found %s reruns once fresh as session-missing", async (_how, id) => {
    const r = await adapter("success").dispatch("default", "hi", {
      origin: origin({ sessionId: id, transcriptPath: undefined }),
    });
    expect(calls()).toBe(2);
    expect(nth("argv", 1)).toContain("--resume");
    expect(nth("argv", 2)).not.toContain("--resume");
    expect(nth("stdin", 2)).toContain("reason: the session transcript is gone");
    expect(r.text).toBe("OK");
    expect(r.session).toMatchObject({ mode: "fresh", reason: "session-missing", originSessionId: id });
  });

  it("a deleted directory runs fresh as cwd-missing", async () => {
    const r = await adapter("success").dispatch("default", "hi", { origin: origin({ cwd: join(root, "gone") }) });
    expect(argv()).not.toContain("--resume");
    expect(dirname(logged("cwd").trim())).toBe(root);
    expect(r.session).toMatchObject({ mode: "fresh", reason: "cwd-missing" });
  });

  it.each([
    ["the root directory", () => "/"],
    ["the home directory", () => app],
  ])("%s runs fresh as cwd-unsafe, outside it", async (_what, cwd) => {
    const r = await adapter("success", { resume: { ...resumeSettings({}), home: app } }).dispatch("default", "hi", {
      origin: origin({ cwd: cwd() }),
    });
    expect(argv()).not.toContain("--resume");
    expect(argv()).not.toContain("--allowedTools");
    expect(dirname(logged("cwd").trim())).toBe(root);
    expect(r.session).toMatchObject({ mode: "fresh", reason: "cwd-unsafe" });
  });

  it("a session id that is not a UUID never reaches --resume", async () => {
    const r = await adapter("success").dispatch("default", "hi", {
      origin: origin({ sessionId: "--dangerously-skip-permissions" }),
    });
    expect(argv()).not.toContain("--resume");
    expect(argv()).not.toContain("--dangerously-skip-permissions");
    expect(r.session).toMatchObject({ mode: "fresh", reason: "no-origin" });
  });

  it("a fork whose answer quotes 'No conversation found' keeps its answer", async () => {
    const r = await adapter("fork-quotes").dispatch("default", "hi", { origin: origin() });
    expect(calls()).toBe(1);
    expect(r.text).toContain("No conversation found");
    expect(r.session).toMatchObject({ mode: "fork", sessionId: FORK_ID });
  });

  it("TIDEGAP_RESUME=off runs fresh as disabled", async () => {
    const r = await adapter("success", { resume: resumeSettings({ resume: "off" }) }).dispatch("default", "hi", {
      origin: origin(),
    });
    expect(argv()).not.toContain("--resume");
    expect(logged("stdin")).toBe("hi");
    expect(r.session).toMatchObject({ mode: "fresh", reason: "disabled" });
  });

  it("a task without an origin keeps today's argv and has no session", async () => {
    const r = await adapter("success").dispatch("default", "hi");
    expect(argv()).toContain("--no-session-persistence");
    expect(after(argv(), "--tools")).toBe("WebSearch,WebFetch");
    expect(r.session).toBeUndefined();
  });

  it("fails a fork that reports the origin's own session id", async () => {
    const err = await failure(adapter("fork-same").dispatch("default", "hi", { origin: origin() }));
    expect(err.message).toContain(ORIGIN_ID);
    expect(err.message).toMatch(/same session id/);
  });

  it("a usage limit in a fork still defers the task", async () => {
    const err = await failure(adapter("limit").dispatch("default", "hi", { origin: origin() }));
    expect(argv()).toContain("--resume");
    expect(err).toBeInstanceOf(ProviderDeferError);
  });

  it("a directory with rule syntax in its name gets no Read rule", async () => {
    const odd = join(root, "my app (copy)");
    mkdirSync(odd);
    await adapter("success").dispatch("default", "hi", { origin: origin({ cwd: odd }) });
    expect(argv()).not.toContain("--allowedTools");
    expect(after(argv(), "--tools")).toBe("Read,Grep,Glob");
  });
});
