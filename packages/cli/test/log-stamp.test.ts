/** UTC time stamps on daemon log lines (batch 43, U3). */

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runListener } from "../src/channels/listener.js";
import { stampsOnceLog } from "../src/commands/tick.js";
import { installLogStamps, removeLogStamps, stampLines } from "../src/log-stamp.js";

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const AT = new Date("2026-12-03T13:01:00.123Z");
const clock = () => AT;
const STAMPED = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /;

describe("stampLines", () => {
  it("covers AE4: a tick line gets the UTC time in front", () => {
    expect(stampLines("", "tick: 0 inspected, 0 dispatched, 0 failed\n", clock)).toEqual({
      out: "2026-12-03T13:01:00.123Z tick: 0 inspected, 0 dispatched, 0 failed\n",
      held: "",
    });
  });

  it("three lines get three stamps; a chunk without a newline is held and completed with one stamp", () => {
    expect(stampLines("", "a\nb\nc\n", clock).out).toBe(
      "2026-12-03T13:01:00.123Z a\n2026-12-03T13:01:00.123Z b\n2026-12-03T13:01:00.123Z c\n",
    );
    const first = stampLines("", "tick: 0 insp", clock);
    expect(first).toEqual({ out: "", held: "tick: 0 insp" });
    expect(stampLines(first.held, "ected\nnext", clock)).toEqual({ out: "2026-12-03T13:01:00.123Z tick: 0 inspected\n", held: "next" });
  });

  it("an empty line keeps its stamp; an empty chunk writes nothing", () => {
    expect(stampLines("", "\n", clock).out).toBe("2026-12-03T13:01:00.123Z \n");
    expect(stampLines("", "", clock)).toEqual({ out: "", held: "" });
  });
});

describe("installLogStamps / removeLogStamps", () => {
  let out: string[];
  let own: typeof process.stdout.write;
  let before: typeof process.stdout.write;
  beforeEach(() => {
    before = process.stdout.write;
    out = [];
    own = ((chunk: string | Uint8Array, cb?: unknown) => {
      out.push(String(chunk));
      if (typeof cb === "function") (cb as () => void)();
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = own;
  });
  afterEach(() => {
    removeLogStamps();
    process.stdout.write = before;
  });

  it("stamps every line, holds a partial one, flushes it on removal and restores the stream", () => {
    installLogStamps(clock);
    installLogStamps(() => new Date(0)); // a second install is a no-op
    process.stdout.write("one\ntwo");
    process.stdout.write(Buffer.from(" more\n"));
    process.stdout.write("held");
    expect(out.join("")).toBe("2026-12-03T13:01:00.123Z one\n2026-12-03T13:01:00.123Z two more\n");
    removeLogStamps();
    expect(out.join("")).toMatch(/2026-12-03T13:01:00\.123Z held\n$/);
    expect(process.stdout.write).toBe(own);
  });

  it("passes the write callback through, also for a held partial line", async () => {
    installLogStamps(clock);
    await new Promise<void>((done) => process.stdout.write("line\n", () => done()));
    await new Promise<void>((done) => process.stdout.write("part", () => done()));
    expect(out).toEqual(["2026-12-03T13:01:00.123Z line\n"]);
  });
});

describe("daemon mode and unit-started ticks only", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-log-stamp-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const env = () => ({ PATH: process.env.PATH ?? "", HOME: dir, TIDEGAP_UPDATE_CHECK: "off" });

  it("tick --daemon stamps its start and tick lines; tick --once prints none", async () => {
    const db = join(dir, "q.db");
    const child = spawn(process.execPath, [ENTRY, "tick", "--daemon", "--interval", "3600", "--no-notify", "--db", db], { env: env() });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const exited = new Promise<number | null>((ok) => child.once("exit", (code) => ok(code)));
    try {
      const deadline = Date.now() + 20_000;
      while (!/tick: /.test(output) && child.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(output).toMatch(/tick: /);
    } finally {
      child.kill("SIGTERM");
    }
    expect(await exited).toBe(0);
    const lines = output.split("\n").filter(Boolean);
    expect(lines.some((l) => /tick daemon: every 3600s/.test(l))).toBe(true);
    expect(lines.every((l) => STAMPED.test(l))).toBe(true);

    const once = spawnSync(process.execPath, [ENTRY, "tick", "--once", "--no-notify", "--db", db], { env: env(), encoding: "utf8" });
    expect(once.stdout).toMatch(/^tick: /m);
    expect(once.stdout).not.toMatch(STAMPED);
  }, 30_000);

  it("tick --once started by launchd or systemd stamps its lines; by hand it prints none", () => {
    const db = join(dir, "q.db");
    const once = (extra: Record<string, string>) =>
      spawnSync(process.execPath, [ENTRY, "tick", "--once", "--no-notify", "--db", db], { env: { ...env(), ...extra }, encoding: "utf8" });
    for (const unit of [{ XPC_SERVICE_NAME: "com.tidegap.tick" }, { INVOCATION_ID: "abc" }] as Record<string, string>[]) {
      const r = once(unit);
      expect(r.status).toBe(0);
      const lines = (r.stdout + r.stderr).split("\n").filter(Boolean);
      expect(lines.some((l) => /^\S+ tick: /.test(l))).toBe(true);
      expect(lines.every((l) => STAMPED.test(l))).toBe(true);
    }
    const manual = once({ XPC_SERVICE_NAME: "application.com.apple.Terminal.123" });
    expect(manual.stdout).toMatch(/^tick: /m);
    expect(manual.stdout).not.toMatch(STAMPED);
    // Only the tick stamps: a --json command under the same unit env prints bare JSON.
    const list = spawnSync(process.execPath, [ENTRY, "queue", "list", "--json", "--db", db], {
      env: { ...env(), XPC_SERVICE_NAME: "com.tidegap.tick" },
      encoding: "utf8",
    });
    expect(JSON.parse(list.stdout).tasks).toEqual([]);
  }, 30_000);

  it("a unit-run tick --once that throws: the error lines are stamped and the exit code stays 1", () => {
    // A directory as the ledger path: the tick throws on open, and the CLI prints the error.
    const r = spawnSync(process.execPath, [ENTRY, "tick", "--once", "--no-notify", "--db", dir], {
      env: { ...env(), XPC_SERVICE_NAME: "com.tidegap.tick", ANTHROPIC_API_KEY: "sk-ant-test-not-a-key" },
      encoding: "utf8",
    });
    // The error text differs by platform (macOS and Linux): check stamps and the exit code only.
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).not.toBe("");
    expect(r.stderr).toMatch(/Error/);
    const lines = (r.stdout + r.stderr).split("\n").filter(Boolean);
    expect(lines.every((l) => STAMPED.test(l))).toBe(true);
  }, 30_000);

  it("stampsOnceLog: the unit and no terminal; a terminal is never stamped", () => {
    expect(stampsOnceLog({ XPC_SERVICE_NAME: "com.tidegap.tick" }, undefined)).toBe(true);
    expect(stampsOnceLog({ INVOCATION_ID: "abc" }, false)).toBe(true);
    expect(stampsOnceLog({ INVOCATION_ID: "abc" }, true)).toBe(false);
    expect(stampsOnceLog({ XPC_SERVICE_NAME: "com.tidegap.tick" }, true)).toBe(false);
    expect(stampsOnceLog({ XPC_SERVICE_NAME: "0" }, false)).toBe(false);
    expect(stampsOnceLog({}, undefined)).toBe(false);
  });

  it("channels serve without --once stamps its lines and restores the stream when it returns", async () => {
    const keys = ["TIDEGAP_TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_TOKEN"] as const;
    const saved = keys.map((k) => process.env[k]);
    for (const k of keys) delete process.env[k];
    const own = process.stderr.write;
    const err: string[] = [];
    const capture = ((chunk: string | Uint8Array) => {
      err.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    process.stderr.write = capture;
    try {
      expect(await runListener({ db: join(dir, "q.db"), envFile: join(dir, "no-env") })).toBe(1);
      expect(process.stderr.write).toBe(capture);
      expect(await runListener({ db: join(dir, "q.db"), envFile: join(dir, "no-env"), once: true })).toBe(1);
    } finally {
      process.stderr.write = own;
      keys.forEach((k, i) => {
        if (saved[i] !== undefined) process.env[k] = saved[i];
      });
    }
    expect(err).toHaveLength(2);
    expect(err[0]).toMatch(STAMPED);
    expect(err[0]).toContain("no TIDEGAP_TELEGRAM_BOT_TOKEN");
    expect(err[1]).toMatch(/^tidegap channels serve: no TIDEGAP_TELEGRAM_BOT_TOKEN/);
  });
});
