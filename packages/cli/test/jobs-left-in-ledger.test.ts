/**
 * A job create the ledger refused after the job row was written (B, AE3, AE4):
 * `tidegap jobs add` and the page's `POST /api/jobs` name the job it left and
 * invite no retry; when the clean-up landed they keep the old refusal.
 *
 * The core proves the error on a real held `BEGIN IMMEDIATE` (core
 * `jobs.test.ts`); here `createJob` writes the job for real, then throws what
 * the core throws, so each surface's words are tested without a busy wait.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { JobsCommandError, runJobsAdd, runJobsShow } from "../src/commands/jobs.js";
import { EXIT } from "../src/commands/channels.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";

/** How the next `createJob` fails: `left` writes the job, then throws the typed error; `undone` throws the plain busy error. */
const next = vi.hoisted(() => ({ fail: undefined as "left" | "left-no-run" | "left-other" | "undone" | undefined }));

vi.mock("@tidegap/core", async (importOriginal) => {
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
      if (fail === "left-other") throw new core.JobLeftInLedgerError(job.jobId, job.pendingTaskId, new Error("disk I/O error in /private/ledger/queue.db"));
      return job;
    },
  };
});

const BUSY = "the ledger is busy (another process held its write lock too long)";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-jobs-left-"));
  next.fail = undefined;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("tidegap jobs add: a create refused after the job was written", () => {
  const flags = (extra: Record<string, unknown> = {}) => ({ db: join(dir, "queue.db"), feed: mockGridFeed(), secretsFile: join(dir, "s.json"), title: "Digest", daily: true, prompt: "p", ...extra });
  async function refusal(p: Promise<unknown>): Promise<JobsCommandError> {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(JobsCommandError);
    return err as JobsCommandError;
  }

  it("exit 1 with the job, its first run and the commands that check and end it; the job is in the ledger", async () => {
    next.fail = "left";
    const err = await refusal(runJobsAdd(flags()));
    const id = /job (job-[0-9a-f]{8})/.exec(err.message)![1]!;
    expect(err.exitCode).toBe(EXIT.failed);
    expect(err.message).toBe(
      `${BUSY} after the job was written: job ${id} is in the ledger and its first run is ${id}~1. Check it with tidegap jobs show ${id} before you schedule it again; end it with tidegap jobs remove ${id}.`,
    );
    expect(err.message).not.toMatch(/not queued|try again/i);
    expect(JSON.parse(await runJobsShow(id, { db: join(dir, "queue.db"), json: true })).status).toBe("active");
  });

  it("with no run written yet it says so; --json gets the same refusal, nothing on stdout", async () => {
    next.fail = "left-no-run";
    const err = await refusal(runJobsAdd(flags({ json: true })));
    const id = /job (job-[0-9a-f]{8})/.exec(err.message)![1]!;
    expect(err.exitCode).toBe(EXIT.failed);
    expect(err.message).toContain(`job ${id} is in the ledger and its first run is not written yet (the next tick writes it).`);
  });

  it("when the clean-up landed it keeps the old refusal: exit 1, the ledger's error", async () => {
    next.fail = "undone";
    const err = await refusal(runJobsAdd(flags()));
    expect(err.exitCode).toBe(EXIT.failed);
    expect(err.message).toBe("database is locked");
  });
});

describe("POST /api/jobs: a create refused after the job was written", () => {
  const PAGE = "page-token-jobs-left-0123456789";
  let ui: UiServer;
  beforeEach(async () => {
    ui = await startUiServer({
      token: PAGE,
      dbPath: join(dir, "queue.db"),
      stateDir: dir,
      assetDir: dir,
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      pollMs: 50,
    });
  });
  afterEach(async () => {
    await ui.close();
  });
  async function api(path: string, json?: unknown): Promise<{ status: number; body: Record<string, any> }> {
    const headers: Record<string, string> = { authorization: `Bearer ${PAGE}` };
    if (json !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${ui.url}${path.replace(/^\//, "")}`, { method: json === undefined ? "GET" : "POST", headers, body: json === undefined ? undefined : JSON.stringify(json) });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
  }
  const JOB = { title: "Mail triage", cadence: { kind: "daily" }, window: { start: "00:00", end: "08:00" }, time_zone: "Europe/Berlin", runner: "prompt", prompt: "check mail" };

  it("409 with code job_left_in_ledger, the job id and its first run; the sentence names the job; the job reads back", async () => {
    next.fail = "left";
    const res = await api("/api/jobs", JOB);
    const id = res.body.job_id as string;
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: `${BUSY} after the job was written: job ${id} is in the ledger and its first run is ${id}~1. Check it with the Jobs view before you schedule it again; end it with Remove on its page.`,
      code: "job_left_in_ledger",
      job_id: id,
      task_id: `${id}~1`,
    });
    expect((await api(`/api/jobs/${id}`)).body.status).toBe("active");
  });

  it("with no run written yet task_id is null", async () => {
    next.fail = "left-no-run";
    const res = await api("/api/jobs", JOB);
    expect(res.status).toBe(409);
    expect(res.body.task_id).toBeNull();
    expect(res.body.error).toContain("its first run is not written yet (the next tick writes it)");
  });

  it("a cause other than a busy ledger is not shown: no raw error, no path", async () => {
    next.fail = "left-other";
    const res = await api("/api/jobs", JOB);
    const id = res.body.job_id as string;
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(`the create failed after the job was written: job ${id} is in the ledger and its first run is ${id}~1. Check it with the Jobs view before you schedule it again; end it with Remove on its page.`);
  });

  it("when the clean-up landed it keeps the old 500", async () => {
    next.fail = "undone";
    const res = await api("/api/jobs", JOB);
    expect(res).toEqual({ status: 500, body: { error: "job action failed" } });
  });
});

