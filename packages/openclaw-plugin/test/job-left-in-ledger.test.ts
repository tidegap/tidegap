/**
 * `schedule_task` with a repeat when the ledger refused the create after the
 * job row was written (B, AE3, AE4): the refusal names the job, as the MCP
 * does; when the clean-up landed it stays the old refusal.
 *
 * The core proves the error on a real held `BEGIN IMMEDIATE` (core
 * `jobs.test.ts`); here `createJob` writes the job for real, then throws what
 * the core throws. The setup file already loaded the plugin with the real
 * core, so this file loads a fresh copy after the mock.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { StubResolvedTool, StubToolPlugin } from "./stub-tool-plugin.js";

const next = vi.hoisted(() => ({ fail: undefined as "left" | "left-no-run" | "undone" | undefined }));

const BUSY = "the ledger is busy (another process held its write lock too long)";

let tmp: string;
let dbPath: string;
let schedule: StubResolvedTool;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "tidegap-plugin-job-left-"));
  dbPath = join(tmp, "queue.db");
  vi.resetModules();
  vi.doMock("@tidegap/core", async (importOriginal) => {
    const core = await importOriginal<typeof import("@tidegap/core")>();
    const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    return {
      ...core,
      createJob: async (...args: Parameters<typeof core.createJob>) => {
        const fail = next.fail;
        next.fail = undefined;
        if (fail === "undone") throw busy();
        const job = await core.createJob(...args);
        if (fail === "left") throw new core.JobLeftInLedgerError(job.jobId, job.pendingTaskId, busy());
        if (fail === "left-no-run") throw new core.JobLeftInLedgerError(job.jobId, undefined, busy());
        return job;
      },
    };
  });
  const fresh = await import("../src/index.js");
  fresh.suppressStartupDispatch();
  schedule = (fresh.default as StubToolPlugin).tools.find((t) => t.name === "schedule_task")!;
});

afterAll(() => {
  vi.doUnmock("@tidegap/core");
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  next.fail = undefined;
});

const daily = () => schedule.execute({ prompt: "nightly digest", deadline: new Date(Date.now() + 30 * 3600_000).toISOString(), repeat: "daily", time_zone: "UTC" }, { dbPath });
async function refusal(): Promise<string> {
  const err = await Promise.resolve(daily()).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);
  return (err as Error).message;
}

describe("schedule_task repeat: a create refused after the job was written", () => {
  it("the refusal names the job, its first run, check_queue_status and cancel_task series=true; no retry", async () => {
    next.fail = "left";
    const text = await refusal();
    const id = /job (job-[0-9a-f]{8})/.exec(text)![1]!;
    expect(text).toBe(
      `schedule_task rejected: ${BUSY} after the job was written: job ${id} is in the ledger and its first run is ${id}~1. Check it with check_queue_status (or tidegap jobs) before you schedule it again; end it with cancel_task series=true on ${id}~1.`,
    );
    expect(text).not.toMatch(/not queued|try again/i);
  });

  it("with no run written yet it names tidegap jobs remove", async () => {
    next.fail = "left-no-run";
    const text = await refusal();
    const id = /job (job-[0-9a-f]{8})/.exec(text)![1]!;
    expect(text).toContain(`its first run is not written yet (the next tick writes it).`);
    expect(text).toContain(`end it with tidegap jobs remove ${id}.`);
  });

  it("when the clean-up landed it keeps the old refusal", async () => {
    next.fail = "undone";
    expect(await refusal()).toBe("database is locked");
  });
});
