/**
 * A job row and a run row for the job view tests, on the shot clock (Sat 5
 * Dec 2026 11:40 in Paris): a daily prompt job to Claude Code in a folder,
 * and a waiting run of it due by tomorrow 08:00.
 */

import { DEFAULT_JOB_CAPS, type JobRecord, type TaskRecord } from "@tidegap/core";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();
const paris = (local: string) => Date.parse(`${local}+01:00`);

export function jobRecord(jobId: string, title: string, extra: Partial<JobRecord> = {}): JobRecord {
  return {
    jobId,
    title,
    status: "active",
    cadence: { kind: "daily" },
    window: { start: "00:00", end: "08:00" },
    timeZone: "Europe/Paris",
    template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "none", cwd: "/home/u/work-inbox" },
    caps: { ...DEFAULT_JOB_CAPS },
    notify: "every_run",
    originHost: "cli",
    createdAt: iso(T0 - 30 * DAY),
    updatedAt: iso(T0 - DAY),
    revision: 1,
    nextSeq: 2,
    consecutiveFailures: 0,
    retryUsed: 0,
    ...extra,
  };
}

export function run(id: string, jobId: string, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "scheduled",
    enqueuedAt: iso(T0 - 10 * HOUR),
    region: "FR",
    title: `run ${id}`,
    jobId,
    deadline: iso(paris("2026-12-06T08:00:00")),
    bodyJson: JSON.stringify({ type: "provider_call", provider: "claude-code", model: "default", prompt: "p" }),
    ...extra,
  };
}

