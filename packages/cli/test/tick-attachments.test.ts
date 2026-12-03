/** The tick's sweep of the attachment store: a run's files go 30 days after their folder was last written. */

import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runTickOnce } from "../src/commands/tick.js";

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

  it("a tick with no LLM adapter and no command work sweeps the store too", async () => {
    const old = taskFolder("t-old", 31);
    const recent = taskFolder("t-recent", 29);
    const r = await tick("");
    expect(r.message).toMatch(/^tick: no adapters configured/);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });
});
