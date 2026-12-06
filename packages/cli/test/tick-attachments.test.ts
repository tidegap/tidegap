/** The tick's sweep of the attachment store: a run's files go 30 days after their folder was last written. */

import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runTickOnce } from "../src/commands/tick.js";
import { RESULT_FILES_SWEPT_META_KEY } from "../src/handoff/results.js";
import { ATTACH_SWEEP_EVERY_MS, ATTACHMENTS_SWEPT_META_KEY, attachmentSweepDue } from "../src/jobs/attachments.js";

const DAY_MS = 86_400_000;

/** Provider keys a developer's shell may set: cleared so the tick sees only the test's env file. */
const ENV_KEYS = ["OLLAMA_HOST", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "TIDEGAP_CLAUDE_CODE", "TIDEGAP_CLAUDE_BIN"];

describe("tick: the attachment sweep", () => {
  let root: string;
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tidegap-tick-attach-"));
    for (const k of ENV_KEYS) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
    process.env.TIDEGAP_CLAUDE_CODE = "0";
  });
  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });

  /** One tick on the test ledger with `env` as its env file. */
  function tick(env: string) {
    writeFileSync(join(root, "env"), env, { mode: 0o600 });
    return runTickOnce({
      db: join(root, "queue.db"),
      envFile: join(root, "env"),
      budgetConfig: join(root, "no-config"),
      notify: false,
      sleepNow: null,
      claudeLookup: { path: join(root, "bin"), home: join(root, "home"), platform: "linux", isExecutable: () => false, loginShell: async () => undefined },
    });
  }

  /** The ledger's record of the last attachment sweep. */
  function stamp(): string | undefined {
    const store = new TaskStore({ dbPath: join(root, "queue.db") });
    try {
      return store.getMeta(ATTACHMENTS_SWEPT_META_KEY);
    } finally {
      store.close();
    }
  }

  /** A task folder as the intake writes it, last written `days` ago. */
  function taskFolder(taskId: string, days: number): string {
    const dir = join(root, "attachments", taskId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "1.csv"), "a,b\n");
    const at = new Date(Date.now() - days * DAY_MS);
    utimesSync(dir, at, at);
    return dir;
  }

  it("a tick removes the folders older than 30 days and keeps the newer ones", async () => {
    const old = taskFolder("t-old", 31);
    const recent = taskFolder("t-recent", 29);
    // A configured provider (a key no call uses: nothing is due) takes the tick down its full path.
    const r = await tick("ANTHROPIC_API_KEY=fixture-not-a-key\n");
    expect(r.message).toMatch(/^tick: 0 inspected, 0 dispatched, 0 failed/);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  it("sweeps on the first tick, not again within the hour, and on the first tick an hour or more later", async () => {
    const t0 = new Date("2026-11-01T09:07:30.000Z");
    vi.useFakeTimers({ now: t0, toFake: ["Date"] });
    try {
      taskFolder("t-1", 31);
      await tick("");
      expect(existsSync(join(root, "attachments", "t-1"))).toBe(false);
      expect(stamp()).toBe(t0.toISOString());
      // A folder that passed 30 days since: kept until the hour is up.
      const late = taskFolder("t-2", 31);
      vi.setSystemTime(t0.getTime() + ATTACH_SWEEP_EVERY_MS - 1);
      await tick("");
      expect(existsSync(late)).toBe(true);
      expect(stamp()).toBe(t0.toISOString());
      vi.setSystemTime(t0.getTime() + ATTACH_SWEEP_EVERY_MS);
      await tick("");
      expect(existsSync(late)).toBe(false);
      expect(stamp()).toBe(new Date(t0.getTime() + ATTACH_SWEEP_EVERY_MS).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it("the sweeps' meta records do not move the ledger change counter, so an idle tick wakes no change feed", async () => {
    const t0 = new Date("2026-11-01T09:07:30.000Z");
    vi.useFakeTimers({ now: t0, toFake: ["Date"] });
    try {
      await tick("");
      const counter = () => {
        const store = new TaskStore({ dbPath: join(root, "queue.db") });
        try {
          return { count: store.ledgerChangeCount(), swept: store.getMeta(RESULT_FILES_SWEPT_META_KEY), stamp: store.getMeta(ATTACHMENTS_SWEPT_META_KEY) };
        } finally {
          store.close();
        }
      };
      const before = counter();
      expect(before.swept).toBe(String(before.count));
      // An hour later both housekeeping records are written again; the counter stays.
      vi.setSystemTime(t0.getTime() + ATTACH_SWEEP_EVERY_MS);
      await tick("");
      const after = counter();
      expect(after.stamp).toBe(new Date(t0.getTime() + ATTACH_SWEEP_EVERY_MS).toISOString());
      expect(after.count).toBe(before.count);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a stamp in the future (the clock went back) or one it cannot read does not hold the sweep", async () => {
    for (const bad of [new Date(Date.now() + 60_000).toISOString(), "not a time"]) {
      const store = new TaskStore({ dbPath: join(root, "queue.db") });
      store.setMeta(ATTACHMENTS_SWEPT_META_KEY, bad);
      store.close();
      const old = taskFolder("t-old", 31);
      await tick("");
      expect(existsSync(old), bad).toBe(false);
    }
  });

  it("attachmentSweepDue at the hour's edges", () => {
    const now = new Date("2026-11-01T09:07:30.000Z");
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    expect(attachmentSweepDue(undefined, now)).toBe(true);
    expect(attachmentSweepDue(ago(0), now)).toBe(false);
    expect(attachmentSweepDue(ago(ATTACH_SWEEP_EVERY_MS - 1), now)).toBe(false);
    expect(attachmentSweepDue(ago(ATTACH_SWEEP_EVERY_MS), now)).toBe(true);
    expect(attachmentSweepDue(ago(-1), now)).toBe(true);
    // Another ISO form of the same instant reads the same.
    expect(attachmentSweepDue("2026-11-01T11:07:30+02:00", now)).toBe(false);
  });

  it("a tick with no LLM adapter and no command work sweeps the store too", async () => {
    const old = taskFolder("t-old", 31);
    const recent = taskFolder("t-recent", 29);
    const r = await tick("");
    expect(r.message).toMatch(/^tick: no adapters configured/);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });
});
