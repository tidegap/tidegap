/**
 * The reads the page server's views add to the store (redesign KTD5): each
 * returns what the full read returns for the fields its caller reads, on a
 * ledger with every status, read and unread rows, titled and untitled rows,
 * empty and missing errors, job runs and ties on enqueue time.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_JOB_CAPS, displayTitle, TaskStore } from "../src/index.js";
import { inZone, times, ZONES } from "./fixtures/time-forms.js";
import type { JobRecord, TaskRecord, TaskStatus } from "../src/index.js";
import { countFinished, countWaitingAfter, countWaitingByDeadline, getMany, getTaskTimes, jobRunTotals, listFinishedOdd, listFinishedPage, listJobRuns, listJobsThatMayNeedYou, listTaskEventsOf, listTaskTimes, listUnreadCompleted, listUnreadFailures, listWaitingAfter, listWaitingOddAfter, unreadCompletedIds } from "../src/storage/view-reads.js";

const STATUSES: TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled"];
const ERRORS = [undefined, "", "boom", "first line\nsecond line", "  \n  spaced"];

describe("listUnreadFailures", () => {
  let dir: string;
  let store: TaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-reads-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    for (let i = 0; i < 140; i++) {
      const status = STATUSES[i % STATUSES.length]!;
      const finished = status === "completed" || status === "failed" || status === "cancelled";
      store.upsert({
        taskId: `t-${i}`,
        status,
        // Every third row ties with the one before.
        enqueuedAt: new Date(Date.UTC(2026, 11, 1) + Math.floor(i / 3) * 60_000).toISOString(),
        region: "FR",
        ...(i % 4 === 0 ? {} : { title: `title ${i}` }),
        bodyJson: i % 9 === 0 ? "not json" : JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: `prompt ${i}`, result: "x".repeat(500) }),
        error: status === "failed" ? ERRORS[i % ERRORS.length] : undefined,
        completedAt: finished && i % 11 !== 0 ? new Date(Date.UTC(2026, 11, 2) + i * 60_000).toISOString() : undefined,
        readAt: finished && i % 5 === 0 ? new Date(Date.UTC(2026, 11, 3)).toISOString() : undefined,
        jobId: i % 6 === 0 ? `job-${i % 2}` : undefined,
      });
    }
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const fields = (r: TaskRecord<unknown>) => ({
    taskId: r.taskId,
    status: r.status,
    enqueuedAt: r.enqueuedAt,
    region: r.region,
    title: displayTitle(r) ?? null,
    error: r.error ?? null,
    completedAt: r.completedAt ?? null,
    jobId: r.jobId ?? null,
  });

  it("returns the unread failed rows of the full read, in its order, with the fields the groups read", () => {
    const full = store.list({ status: "failed", unread: true });
    expect(full.length).toBeGreaterThan(5);
    expect(listUnreadFailures(store).map(fields)).toEqual(full.map(fields));
  });

  it("with a limit returns the last rows of the full read, in its order, tied times included", () => {
    const full = store.list({ status: "failed", unread: true });
    for (const limit of [0, 1, 2, 5, full.length, full.length + 3]) {
      expect(listUnreadFailures(store, limit).map(fields)).toEqual(full.slice(Math.max(0, full.length - limit)).map(fields));
    }
  });

  it("reads the body only for a row without a title", () => {
    for (const r of listUnreadFailures(store)) expect([r.taskId, r.bodyJson !== undefined]).toEqual([r.taskId, r.title === undefined && store.get(r.taskId)!.bodyJson !== undefined]);
  });

  it("follows a read marker set or cleared", () => {
    const first = listUnreadFailures(store)[0]!;
    store.markRead(first.taskId);
    expect(listUnreadFailures(store).map((r) => r.taskId)).not.toContain(first.taskId);
    store.markUnread(first.taskId);
    expect(listUnreadFailures(store).map((r) => r.taskId)).toContain(first.taskId);
    expect(listUnreadFailures(store).length).toBe(store.countUnread({ status: "failed" }));
  });
});

describe("the Agenda's reads", () => {
  let dir: string;
  let store: TaskStore;
  const NOW = Date.UTC(2026, 11, 5, 10, 40);
  const iso = (ms: number) => new Date(ms).toISOString();
  // Planned times around now: none, odd forms, ties, past and future.
  const TIMES: (string | undefined)[] = [
    undefined,
    iso(NOW - 3_600_000),
    iso(NOW),
    iso(NOW + 30_000),
    iso(NOW + 3_600_000),
    iso(NOW + 3_600_000),
    iso(NOW + 86_400_000),
    "2026-12-05T12:40:00+01:00",
    "2026-12-06T09:00:00",
    "not a time",
  ];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-reads-agenda-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    for (let i = 0; i < 120; i++) {
      const status = STATUSES[i % STATUSES.length]!;
      const finished = status === "completed" || status === "failed" || status === "cancelled";
      store.upsert({
        taskId: `t-${String(i).padStart(3, "0")}`,
        status,
        enqueuedAt: iso(Date.UTC(2026, 11, 1) + Math.floor(i / 3) * 60_000),
        region: "FR",
        title: `title ${i}`,
        scheduledFor: TIMES[i % TIMES.length],
        // Every fourth finish ties with the one before; some have none.
        completedAt: finished && i % 13 !== 0 ? iso(Date.UTC(2026, 11, 2) + Math.floor(i / 4) * 60_000) : undefined,
        readAt: finished && i % 5 === 0 ? iso(Date.UTC(2026, 11, 3)) : undefined,
      });
    }
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const ids = (rows: TaskRecord<unknown>[]) => rows.map((r) => r.taskId).sort();

  it("the due read, listWaitingAfter and listWaitingOddAfter hold every waiting row exactly once", () => {
    const after = iso(NOW);
    const due = store.list({ status: ["queued", "scheduled"], scheduledBy: after });
    const rest = listWaitingAfter(store, after, { limit: 1000 });
    const odd = listWaitingOddAfter(store, after);
    const all = store.list({ status: ["queued", "scheduled"] });
    expect([...ids(due), ...ids(rest), ...ids(odd)].sort()).toEqual(ids(all));
    expect(new Set([...ids(due), ...ids(rest), ...ids(odd)]).size).toBe(all.length);
    // listWaitingAfter holds only both cores' form, each after now; the rows without a time are odd.
    for (const r of rest) expect(new Date(Date.parse(r.scheduledFor!)).toISOString()).toBe(r.scheduledFor);
    expect(odd.filter((r) => r.scheduledFor === undefined).length).toBe(all.filter((r) => r.scheduledFor === undefined).length);
  });

  it("pages listWaitingAfter by cursor without a gap or a repeat, ties included, in time order", () => {
    const after = iso(NOW);
    const whole = listWaitingAfter(store, after, { limit: 1000 });
    const paged: TaskRecord<unknown>[] = [];
    let cursor: { at: string; id: string } | undefined;
    for (;;) {
      const page = listWaitingAfter(store, after, { limit: 3, ...(cursor ? { cursor } : {}) });
      paged.push(...page);
      if (page.length < 3) break;
      const last = page[page.length - 1]!;
      cursor = { at: last.scheduledFor!, id: last.taskId };
    }
    expect(paged.map((r) => r.taskId)).toEqual(whole.map((r) => r.taskId));
    const keys = whole.map((r) => Date.parse(r.scheduledFor!));
    expect(keys).toEqual([...keys].sort((x, y) => x - y));
  });

  it("countWaitingAfter counts what listWaitingAfter holds, per planned time", () => {
    const after = iso(NOW);
    const rows = listWaitingAfter(store, after, { limit: 1000 });
    const expected = new Map<string, number>();
    for (const r of rows) expected.set(r.scheduledFor!, (expected.get(r.scheduledFor!) ?? 0) + 1);
    const counted = new Map(countWaitingAfter(store, after).map((c) => [c.at, c.count]));
    expect(counted).toEqual(expected);
  });

  it("markReadMany marks only unread rows of its status, in one write, and returns them in the order asked", () => {
    const unread = (status: TaskStatus) => store.list({ status, unread: true }).map((r) => r.taskId);
    const completed = unread("completed");
    const failed = unread("failed");
    const ask = [failed[0]!, ...completed.slice(0, 3).reverse(), "missing", completed[0]!];
    expect(store.markReadMany(ask, "completed", "2026-12-05T10:40:00.000Z")).toEqual(completed.slice(0, 3).reverse());
    expect(store.get(failed[0]!)!.readAt).toBeUndefined();
    expect(store.get(completed[0]!)!.readAt).toBe("2026-12-05T10:40:00.000Z");
    // A second call marks nothing and keeps the first time.
    expect(store.markReadMany(ask, "completed")).toEqual([]);
    expect(store.get(completed[0]!)!.readAt).toBe("2026-12-05T10:40:00.000Z");
    expect(store.markReadMany([], "failed")).toEqual([]);
  });

  it("listUnreadCompleted pages the unread completed rows newest first without a gap", () => {
    const full = store.list({ status: "completed", unread: true });
    const paged: TaskRecord<unknown>[] = [];
    let before: { at: string; id: string } | undefined;
    for (;;) {
      const page = listUnreadCompleted(store, { limit: 2, ...(before ? { before } : {}) });
      paged.push(...page);
      if (page.length < 2) break;
      const last = page[page.length - 1]!;
      before = { at: last.completedAt ?? "", id: last.taskId };
    }
    expect(ids(paged)).toEqual(ids(full));
    expect(paged.length).toBe(store.countUnread({ status: "completed" }));
    const finish = paged.map((r) => r.completedAt ?? "");
    expect(finish).toEqual([...finish].sort().reverse());
  });

  it("unreadCompletedIds lists the ids of listUnreadCompleted's rows, in its order", () => {
    for (const limit of [0, 1, 3, 1000]) {
      expect(unreadCompletedIds(store, limit)).toEqual(listUnreadCompleted(store, { limit }).map((r) => r.taskId));
    }
  });

  it("getMany returns the rows get returns, in the order asked, unknown ids left out", () => {
    const want = ["t-007", "missing", "t-001", "t-007", "t-100"];
    expect(getMany(store, want)).toEqual(["t-007", "t-001", "t-100"].map((id) => store.get(id)));
    expect(getMany(store, [])).toEqual([]);
  });
});

/**
 * The job pane's reads: a job's finished runs, paged newest first, their
 * count and their grams in all, against the full read of the job's rows and
 * the grams `runView` reads from each receipt (camelCase, snake_case, both,
 * null, a string, none).
 */
describe("the job pane's reads", () => {
  let dir: string;
  let store: TaskStore;
  const RECEIPTS: (Record<string, unknown> | undefined)[] = [
    undefined,
    { estimatedCarbonGCo2: 1.25 },
    { estimatedCarbonGCo2: 2, actualCarbonGCo2: 0.5 },
    { estimated_carbon_g_co2: 3.5 },
    { estimated_carbon_g_co2: 1, actual_carbon_g_co2: 4 },
    { estimatedCarbonGCo2: 2, actualCarbonGCo2: null, actual_carbon_g_co2: 7 },
    { estimatedCarbonGCo2: 2, actualCarbonGCo2: "9" },
    { estimatedCarbonGCo2: "x" },
    { actualCarbonGCo2: 1.5, actual_carbon_g_co2: 99 },
    {},
  ];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-reads-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    for (let i = 0; i < 90; i++) {
      const status = STATUSES[i % STATUSES.length]!;
      const finished = status === "completed" || status === "failed" || status === "cancelled";
      store.upsert({
        // Every eighth row is a retry (an attempt of a run, not a run).
        taskId: i % 8 === 7 ? `job-a~${String(i - 1).padStart(3, "0")}r` : `job-a~${String(i).padStart(3, "0")}`,
        status,
        enqueuedAt: new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString(),
        // Finished in another order than enqueued (37 is prime to 90), every third finish tied with two others.
        ...(finished ? { completedAt: new Date(Date.UTC(2026, 11, 2) + Math.floor(((i * 37) % 90) / 3) * 60_000).toISOString() } : {}),
        region: "FR",
        jobId: i % 10 === 9 ? "job-b" : "job-a",
        receipt: RECEIPTS[i % RECEIPTS.length] as never,
      });
    }
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Every finished attempt of a job, newest finish first (then the id, descending). */
  const attempts = (jobId: string) =>
    store
      .list({ jobId, status: ["completed", "failed", "cancelled"] })
      .sort((a, b) => (a.completedAt === b.completedAt ? (a.taskId < b.taskId ? 1 : -1) : a.completedAt! < b.completedAt! ? 1 : -1));
  /** Its runs: the attempts that are not retries. */
  const finished = (jobId: string) => attempts(jobId).filter((r) => !/~\d+x?r\d*$/.test(r.taskId));
  const after = (rows: TaskRecord<unknown>[], at: TaskRecord<unknown>) =>
    rows.filter((r) => r.completedAt! < at.completedAt! || (r.completedAt === at.completedAt && r.taskId < at.taskId));
  const gramsOf = (r: TaskRecord<unknown>) => {
    const g = r.receipt?.actualCarbonGCo2 ?? r.receipt?.estimatedCarbonGCo2;
    return typeof g === "number" && Number.isFinite(g) ? g : 0;
  };

  it("pages a job's runs, retries left out, newest finish first by cursor, ties included, without a gap or a repeat", () => {
    const all = finished("job-a");
    expect(all.length).toBeGreaterThan(30);
    expect(attempts("job-a").length).toBeGreaterThan(all.length);
    for (const limit of [1, 4, 20]) {
      const seen: string[] = [];
      let before: { at: string; id: string } | undefined;
      for (;;) {
        const page = listJobRuns(store, "job-a", { before, limit });
        seen.push(...page.map((r) => r.taskId));
        if (page.length < limit) break;
        const last = page[page.length - 1]!;
        before = { at: last.completedAt!, id: last.taskId };
      }
      expect(seen).toEqual(all.map((r) => r.taskId));
    }
    expect(listJobRuns(store, "job-a", { limit: 3 })).toEqual(all.slice(0, 3));
  });

  it("listTaskEventsOf returns each task's events of the kinds asked, as listTaskEvents orders them", () => {
    const ids = ["job-a~000", "job-a~001", "job-a~002", "job-a~003"];
    for (const [i, id] of ids.entries()) {
      for (let k = 0; k <= i; k++) store.recordEvent(id, { kind: k % 2 === 0 ? "deferred" : "dispatched", details: { retry_at: `2026-12-0${k + 1}T00:00:00.000Z` } });
    }
    const kinds = ["deferred", "dispatched"] as const;
    const got = listTaskEventsOf(store, [...ids, "missing", "job-a~000"], kinds);
    for (const id of ids) expect(got.get(id) ?? []).toEqual(store.listTaskEvents(id).filter((e) => (kinds as readonly string[]).includes(e.kind)));
    expect(got.has("missing")).toBe(false);
    expect(listTaskEventsOf(store, [], kinds).size).toBe(0);
  });

  it("counts the runs (retries left out) and sums the grams of every attempt as the full read does, after a cursor too", () => {
    for (const jobId of ["job-a", "job-b", "job-none"]) {
      const all = finished(jobId);
      const totals = jobRunTotals(store, jobId);
      expect(totals.count).toBe(all.length);
      expect(totals.grams).toBeCloseTo(attempts(jobId).reduce((n, r) => n + gramsOf(r), 0), 9);
      if (all.length < 5) continue;
      const at = all[4]!;
      const rest = all.slice(5);
      const later = jobRunTotals(store, jobId, { before: { at: at.completedAt!, id: at.taskId } });
      expect(later.count).toBe(rest.length);
      expect(later.grams).toBeCloseTo(after(attempts(jobId), at).reduce((n, r) => n + gramsOf(r), 0), 9);
    }
  });
});

/**
 * The Agenda's waiting reads on every stored time form (the tick's corpus):
 * the due read and the two waiting reads hold every waiting row once, in
 * every zone `Date.parse` may read a time without an offset in; the paged
 * read's text order is its `Date.parse` order, so paging by the stored text
 * loses no row and repeats none.
 */
describe("the Agenda's waiting reads on every stored time form", () => {
  const NOW = Date.parse("2026-11-01T09:07:30.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  let dir: string;
  let store: TaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-reads-forms-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    let n = 0;
    for (const value of times(NOW)) {
      for (const status of ["scheduled", "queued", "completed"] as TaskStatus[]) {
        store.upsert({ taskId: `f${String(n++).padStart(4, "0")}`, status, enqueuedAt: iso(NOW - 3_600_000), region: "FR", ...(value === null ? {} : { scheduledFor: value }) });
      }
    }
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("partitions the waiting rows, in every zone", () => {
    const after = iso(NOW);
    for (const zone of ZONES) {
      inZone(zone, () => {
        const due = store.list({ status: ["queued", "scheduled"], scheduledBy: after });
        const rest = listWaitingAfter(store, after, { limit: 10_000 });
        const odd = listWaitingOddAfter(store, after);
        const all = store.list({ status: ["queued", "scheduled"] });
        const got = [...due, ...rest, ...odd].map((r) => r.taskId);
        expect(got.length, zone).toBe(all.length);
        expect(new Set(got), zone).toEqual(new Set(all.map((r) => r.taskId)));
        // Every row the paged read holds is after now for `Date.parse` too, in every zone.
        for (const r of rest) expect(Date.parse(r.scheduledFor!) > NOW, `${zone} ${r.scheduledFor}`).toBe(true);
      });
    }
  });

  it("pages by the stored text in Date.parse order: no gap, no repeat, at every page size", () => {
    const after = iso(NOW);
    const whole = listWaitingAfter(store, after, { limit: 10_000 });
    expect(whole.length).toBeGreaterThan(10);
    const order = [...whole].sort((a, b) => Date.parse(a.scheduledFor!) - Date.parse(b.scheduledFor!) || (a.taskId < b.taskId ? -1 : 1));
    expect(whole.map((r) => r.taskId)).toEqual(order.map((r) => r.taskId));
    for (const size of [1, 2, 5]) {
      const paged: string[] = [];
      let cursor: { at: string; id: string } | undefined;
      for (;;) {
        const page = listWaitingAfter(store, after, { limit: size, ...(cursor ? { cursor } : {}) });
        paged.push(...page.map((r) => r.taskId));
        if (page.length < size) break;
        cursor = { at: page[page.length - 1]!.scheduledFor!, id: page[page.length - 1]!.taskId };
      }
      expect(paged, String(size)).toEqual(whole.map((r) => r.taskId));
    }
  });
});

describe("listJobsThatMayNeedYou", () => {
  let dir: string;
  let store: TaskStore;
  const T = Date.UTC(2026, 11, 5, 10);

  function job(jobId: string, extra: Partial<JobRecord> = {}): JobRecord {
    return {
      jobId,
      title: jobId,
      status: "active",
      cadence: { kind: "daily" },
      timeZone: "Europe/Paris",
      template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "none" },
      caps: { ...DEFAULT_JOB_CAPS },
      notify: "every_run",
      createdAt: new Date(T).toISOString(),
      updatedAt: new Date(T).toISOString(),
      revision: 1,
      nextSeq: 2,
      consecutiveFailures: 0,
      retryUsed: 0,
      ...extra,
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-reads-jobs-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns every job the page's Needs you rule can name and no healthy one", () => {
    const command = (secrets: string[]) => ({ runner: "command" as const, command: "run.sh", secrets });
    const jobs: [JobRecord, boolean][] = [
      [job("healthy"), false],
      [job("healthy-command", { template: command([]) }), false],
      [job("secrets", { template: command(["API_TOKEN"]) }), true],
      [job("secrets-paused", { status: "paused", pauseReason: "manual", template: command(["API_TOKEN"]) }), false],
      [job("failing", { consecutiveFailures: 2, lastOutcome: "failed" }), true],
      [job("recovered", { consecutiveFailures: 0, lastOutcome: "ok" }), false],
      [job("failed-once-ok-now", { consecutiveFailures: 1, lastOutcome: "ok" }), false],
      [job("paused-by-you", { status: "paused", pauseReason: "manual" }), false],
      [job("paused-itself", { status: "paused", pauseReason: "auto: Claude Code is not signed in" }), true],
      [job("paused-Auto", { status: "paused", pauseReason: "Auto: not the prefix" }), false],
      [job("ended-failing", { status: "ended", consecutiveFailures: 3, lastOutcome: "failed" }), false],
      [job("removed-auto", { status: "removed", pauseReason: "auto: x" }), false],
      [job("held", { pendingTaskId: "held~1" }), true],
      [job("dispatched", { pendingTaskId: "dispatched~1" }), false],
      [job("held-extra", { extraTaskId: "held-extra~1x" }), true],
    ];
    for (const [j] of jobs) store.insertJob(j);
    for (const id of ["held~1", "dispatched~1", "held-extra~1x"]) {
      store.upsert({ taskId: id, status: "scheduled", enqueuedAt: new Date(T).toISOString(), region: "FR", bodyJson: "{}" });
    }
    store.recordEvent("held~1", { kind: "deferred", actor: "tick", details: { retry_at: new Date(T + 3_600_000).toISOString() } });
    store.recordEvent("held-extra~1x", { kind: "deferred", actor: "tick", details: { retry_at: new Date(T + 3_600_000).toISOString() } });
    store.recordEvent("dispatched~1", { kind: "dispatched", actor: "tick" });
    // Rows that read as a corrupt template: each one way `rowToJob` cannot read.
    const db = (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db;
    const corrupt: [string, string, string][] = [
      ["not-json", "template_json", "{not json"],
      ["array", "template_json", "[]"],
      ["number", "template_json", "7"],
      ["wrong-runner", "template_json", JSON.stringify({ runner: "command", command: "x", secrets: [] })],
      ["no-prompt", "template_json", JSON.stringify({ runner: "prompt", provider: "claude-code" })],
      ["prompt-number", "template_json", JSON.stringify({ runner: "prompt", prompt: 5, provider: "claude-code" })],
      ["monthly", "cadence", "monthly"],
    ];
    for (const [id, column, value] of corrupt) {
      store.insertJob(job(id, { status: id === "array" ? "paused" : "active", pauseReason: id === "array" ? "manual" : undefined }));
      db.prepare(`UPDATE jobs SET ${column} = ? WHERE job_id = ?`).run(value, id);
    }
    store.insertJob(job("secrets-not-array", { template: command([]) }));
    db.prepare(`UPDATE jobs SET template_json = ? WHERE job_id = ?`).run(JSON.stringify({ runner: "command", command: "x", secrets: "API" }), "secrets-not-array");
    store.insertJob(job("ended-corrupt", { status: "ended" }));
    db.prepare(`UPDATE jobs SET template_json = '{not json' WHERE job_id = ?`).run("ended-corrupt");

    const got = listJobsThatMayNeedYou(store).map((j) => j.jobId).sort();
    const want = [...jobs.filter(([, may]) => may).map(([j]) => j.jobId), ...corrupt.map(([id]) => id), "secrets-not-array"].sort();
    expect(got).toEqual(want);
    // Every row the full read calls corrupt is among them.
    const full = store.listJobs({ status: ["active", "paused"] }).filter((j) => j.pauseReason === "corrupt template").map((j) => j.jobId);
    expect(full.every((id) => got.includes(id))).toBe(true);
    expect(full.length).toBe(corrupt.length + 1);
  });
});

describe("the Journal's reads", () => {
  const NOW = Date.parse("2026-11-01T09:07:30.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const FINISHED: TaskStatus[] = ["completed", "failed", "cancelled"];
  const WORDS = ["Inbox summary", "50% off_sale", 'say "hi"', "back\\slash", "plain", "INBOX SUMMARY", "Ünïcode inbox"];
  let dir: string;
  let store: TaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-reads-journal-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    let n = 0;
    for (const value of times(NOW)) {
      for (const status of [...FINISHED, "scheduled"] as TaskStatus[]) {
        const i = n++;
        const word = WORDS[i % WORDS.length]!;
        store.upsert({
          taskId: `j${String(i).padStart(4, "0")}`,
          status,
          enqueuedAt: iso(NOW - 3_600_000),
          region: "FR",
          ...(value === null ? {} : { completedAt: value }),
          ...(i % 3 === 0 ? {} : { title: `t ${i % 4 === 0 ? word : "x"}` }),
          bodyJson: i % 13 === 0 ? "not json" : JSON.stringify({ type: "provider_call", provider: i % 2 ? "anthropic" : "openai", model: "m", prompt: `p ${i % 5 === 0 ? word : "y"}` }),
          ...(status === "completed" ? { result: { text: `r ${i % 7 === 1 ? word : "z"}`, ...(i % 11 === 0 ? { summary: `s ${word}` } : {}) } } : {}),
          ...(status === "failed" ? { error: `e ${i % 6 === 2 ? word : "w"}` } : {}),
          ...(i % 4 === 1 ? { readAt: iso(NOW) } : {}),
          ...(i % 8 === 0 ? { jobId: "job-a" } : i % 8 === 4 ? { jobId: "job-b" } : {}),
        });
      }
    }
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** SQLite's LIKE: A to Z without case, every other character as written. */
  const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const has = (field: unknown, q: string) => typeof field === "string" && fold(field).includes(fold(q));
  const body = (r: TaskRecord<unknown>): Record<string, unknown> => {
    try {
      const b = JSON.parse(r.bodyJson ?? "") as unknown;
      return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const result = (r: TaskRecord<unknown>) => (r.result ?? {}) as Record<string, unknown>;
  const first = (r: TaskRecord<unknown>, q: string, jobIds: readonly string[]) => has(r.title, q) || has(body(r).prompt, q) || (!!r.jobId && jobIds.includes(r.jobId));
  const inResult = (r: TaskRecord<unknown>, q: string) => has(result(r).text, q) || has(result(r).summary, q) || has(r.error, q);
  type Filter = Parameters<typeof listFinishedPage>[1];
  /** The full read with the same filter in JavaScript: the 0.32.0 Journal's path. */
  const reference = (f: Filter) =>
    store.list({ status: FINISHED }).filter((r) => {
      if (f.statuses && f.statuses.length > 0 && !f.statuses.includes(r.status as never)) return false;
      if (f.newResults && !(r.status === "completed" && !r.readAt)) return false;
      if (f.jobId !== undefined && r.jobId !== f.jobId) return false;
      if (f.provider !== undefined && body(r).provider !== f.provider) return false;
      if (f.text) {
        const a = first(r, f.text.query, f.text.jobIds);
        const b = inResult(r, f.text.query);
        if (f.text.pass === "first" ? !a : f.text.pass === "result" ? a || !b : !(a || b)) return false;
      }
      return true;
    });
  const ids = (rows: readonly TaskRecord<unknown>[]) => rows.map((r) => r.taskId).sort();
  const FILTERS: Filter[] = [
    {},
    { statuses: ["failed"] },
    { statuses: ["completed", "cancelled"] },
    { newResults: true },
    { jobId: "job-a" },
    { provider: "openai" },
    ...WORDS.flatMap((query) => (["first", "result", "any"] as const).map((pass) => ({ text: { query, jobIds: [], pass } }))),
    { text: { query: "inbox", jobIds: ["job-b"], pass: "first" } },
    { text: { query: "%", jobIds: [], pass: "any" } },
    { text: { query: "_", jobIds: [], pass: "any" } },
    { statuses: ["completed"], newResults: true, provider: "anthropic", text: { query: "inbox summary", jobIds: ["job-a"], pass: "any" } },
  ];

  it("the page read and the odd read hold every finished row of each filter exactly once", () => {
    for (const f of FILTERS) {
      const page = listFinishedPage(store, f, { limit: 100_000 });
      const odd = listFinishedOdd(store, f);
      const all = [...page, ...odd];
      expect(ids(all), JSON.stringify(f)).toEqual(ids(reference(f)));
      expect(new Set(all.map((r) => r.taskId)).size).toBe(all.length);
      // The page read holds only rows in both cores' form.
      for (const r of page) expect(new Date(Date.parse(r.completedAt!)).toISOString()).toBe(r.completedAt);
      expect(countFinished(store, f).matches, JSON.stringify(f)).toBe(page.length);
    }
  });

  it("a search matches `%`, `_`, quotes and the backslash as written, never as a pattern", () => {
    const pct = reference({ text: { query: "%", jobIds: [], pass: "any" } });
    expect(pct.length).toBeGreaterThan(0);
    for (const r of pct) expect(first(r, "%", []) || inResult(r, "%")).toBe(true);
    expect(listFinishedPage(store, { text: { query: "50% off_sale", jobIds: [], pass: "any" } }, { limit: 10_000 }).length).toBeGreaterThan(0);
    expect(listFinishedPage(store, { text: { query: "50x off_sale", jobIds: [], pass: "any" } }, { limit: 10_000 })).toEqual([]);
    expect(listFinishedPage(store, { text: { query: "off-sale", jobIds: [], pass: "any" } }, { limit: 10_000 })).toEqual([]);
    expect(listFinishedPage(store, { text: { query: 'say "hi"', jobIds: [], pass: "first" } }, { limit: 10_000 }).length).toBeGreaterThan(0);
    store.upsert({ taskId: "bs", status: "completed", enqueuedAt: iso(NOW), region: "FR", completedAt: iso(NOW), title: "a back\\slash title" });
    expect(listFinishedPage(store, { text: { query: "back\\slash", jobIds: [], pass: "first" } }, { limit: 10_000 }).map((r) => r.taskId)).toEqual(["bs"]);
    expect(listFinishedPage(store, { text: { query: "back\\\\slash", jobIds: [], pass: "first" } }, { limit: 10_000 })).toEqual([]);
  });

  it("pages newest first by the stored text in Date.parse order: no gap, no repeat, at every page size", () => {
    const whole = listFinishedPage(store, {}, { limit: 100_000 });
    expect(whole.length).toBeGreaterThan(20);
    const order = [...whole].sort((a, b) => Date.parse(b.completedAt!) - Date.parse(a.completedAt!) || (a.taskId < b.taskId ? 1 : -1));
    expect(whole.map((r) => r.taskId)).toEqual(order.map((r) => r.taskId));
    for (const size of [1, 3, 7]) {
      const paged: string[] = [];
      let before: { at: string; id: string } | undefined;
      for (;;) {
        const page = listFinishedPage(store, {}, { limit: size, ...(before ? { before } : {}) });
        paged.push(...page.map((r) => r.taskId));
        if (page.length < size) break;
        before = { at: page[page.length - 1]!.completedAt!, id: page[page.length - 1]!.taskId };
      }
      expect(paged, String(size)).toEqual(whole.map((r) => r.taskId));
    }
  });

  it("each filter pages through the per-status merge in one order: ties within and across statuses, no gap, no repeat", () => {
    // Five rows per status at one canonical time, ids interleaved across the statuses, and two more times.
    const tie = iso(NOW - 120_000);
    let k = 0;
    for (const at of [tie, iso(NOW - 60_000), iso(NOW - 180_000)]) {
      for (let i = 0; i < 15; i++) {
        const status = FINISHED[i % 3]!;
        store.upsert({
          taskId: `tie${String(k++).padStart(3, "0")}`,
          status,
          enqueuedAt: iso(NOW - 3_600_000),
          region: "FR",
          completedAt: at,
          title: `t ${i % 2 ? "inbox" : "x"}`,
          bodyJson: JSON.stringify({ provider: i % 2 ? "anthropic" : "openai", prompt: "p" }),
          ...(i % 4 === 0 ? { jobId: "job-a" } : {}),
          ...(status === "completed" && i % 2 === 0 ? { readAt: iso(NOW) } : {}),
        });
      }
    }
    const order = (rows: readonly TaskRecord<unknown>[]) =>
      [...rows].sort((a, b) => Date.parse(b.completedAt!) - Date.parse(a.completedAt!) || (a.taskId < b.taskId ? 1 : -1)).map((r) => r.taskId);
    const canonical = (r: TaskRecord<unknown>) => typeof r.completedAt === "string" && Number.isFinite(Date.parse(r.completedAt)) && new Date(Date.parse(r.completedAt)).toISOString() === r.completedAt;
    const filters: Filter[] = [{}, { statuses: ["completed", "cancelled"] }, { newResults: true }, { jobId: "job-a" }, { provider: "openai" }, { text: { query: "inbox", jobIds: [], pass: "any" } }];
    for (const f of filters) {
      const want = order(reference(f).filter(canonical));
      expect(want.length, JSON.stringify(f)).toBeGreaterThan(3);
      for (const size of [1, 2, 4, 1000]) {
        const paged: string[] = [];
        let before: { at: string; id: string } | undefined;
        for (let guard = 0; guard < 1000; guard++) {
          const page = listFinishedPage(store, f, { limit: size, ...(before ? { before } : {}) });
          expect(page.length).toBeLessThanOrEqual(size);
          paged.push(...page.map((r) => r.taskId));
          if (page.length < size) break;
          before = { at: page[page.length - 1]!.completedAt!, id: page[page.length - 1]!.taskId };
        }
        expect(paged, `${JSON.stringify(f)} ${size}`).toEqual(want);
      }
    }
  });

  it("countFinished counts matches only when asked, and each span on its own, for a filter too", () => {
    const from = iso(NOW - 3_600_000);
    const to = iso(NOW + 61_000);
    for (const f of [{}, { statuses: ["failed"] }, { newResults: true }, { provider: "openai" }, { text: { query: "inbox", jobIds: [], pass: "any" } }] as Filter[]) {
      const page = listFinishedPage(store, f, { limit: 100_000 });
      const inSpan = (sp: { from?: string; to?: string }) => page.filter((r) => (sp.from === undefined || r.completedAt! >= sp.from) && (sp.to === undefined || r.completedAt! < sp.to)).length;
      const spans = [{ from }, { to }, { from, to }, {}];
      const without = countFinished(store, f, { from, to, matches: false, spans });
      expect(without.matches, JSON.stringify(f)).toBe(0);
      expect(without.spans, JSON.stringify(f)).toEqual(spans.map(inSpan));
      const asked = countFinished(store, f, { from, to, spans });
      expect(asked.matches, JSON.stringify(f)).toBe(inSpan({ from, to }));
      expect(asked.spans).toEqual(without.spans);
      // The totals are the whole Journal's, whatever the filter.
      expect([asked.total, asked.newResults]).toEqual([store.list({ status: FINISHED }).length, store.countUnread({ status: "completed" })]);
      expect(countFinished(store, f, { matches: false })).toMatchObject({ matches: 0, spans: [] });
    }
  });

  it("date bounds keep exactly the rows Date.parse places in them, in every zone; counts and spans agree", () => {
    const from = iso(NOW - 3_600_000);
    const to = iso(NOW + 61_000);
    for (const zone of ZONES) {
      inZone(zone, () => {
        const page = listFinishedPage(store, {}, { from, to, limit: 100_000 });
        const odd = listFinishedOdd(store, {}).filter((r) => {
          const t = Date.parse(r.completedAt ?? "");
          return t >= Date.parse(from) && t < Date.parse(to);
        });
        const want = store.list({ status: FINISHED }).filter((r) => {
          const t = Date.parse(r.completedAt ?? "");
          return t >= Date.parse(from) && t < Date.parse(to);
        });
        expect(ids([...page, ...odd]), zone).toEqual(ids(want));
      });
    }
    const counts = countFinished(store, {}, { from, to, spans: [{ from }, { to }, { from, to }, {}] });
    const all = listFinishedPage(store, {}, { limit: 100_000 });
    expect(counts.matches).toBe(listFinishedPage(store, {}, { from, to, limit: 100_000 }).length);
    expect(counts.spans).toEqual([
      all.filter((r) => r.completedAt! >= from).length,
      all.filter((r) => r.completedAt! < to).length,
      counts.matches,
      all.length,
    ]);
    expect(counts.total).toBe(store.list({ status: FINISHED }).length);
    expect(counts.newResults).toBe(store.countUnread({ status: "completed" }));
  });

  it("reads lean rows: the runner, the start of the result, and in a result pass the words around a match", () => {
    const long = `${"word ".repeat(400)}the needle is here${" tail".repeat(400)}`;
    store.upsert({ taskId: "lean", status: "completed", enqueuedAt: iso(NOW), region: "FR", completedAt: iso(NOW + 9e9), title: "Lean", bodyJson: JSON.stringify({ provider: "openai", prompt: "x".repeat(5000) }), result: { text: long, raw: "y".repeat(5000) } });
    store.upsert({ taskId: "derived", status: "completed", enqueuedAt: iso(NOW), region: "FR", completedAt: iso(NOW + 9e9 - 1), bodyJson: JSON.stringify({ provider: "anthropic", prompt: "Derive me\nmore" }), result: { text: 42 } });
    const [lean, derived] = listFinishedPage(store, {}, { limit: 2 });
    expect(lean!.taskId).toBe("lean");
    expect(JSON.parse(lean!.bodyJson!)).toEqual({ provider: "openai" });
    expect((lean!.result as Record<string, unknown>).text).toBe(long.slice(0, 800));
    expect((lean!.result as Record<string, unknown>).raw).toBeUndefined();
    // A row without a title keeps its whole body (its title comes from the prompt); a text that is not a string reads as none.
    expect(displayTitle(derived!)).toBe("Derive me");
    expect((derived!.result as Record<string, unknown>).text).toBeNull();
    const [hit] = listFinishedPage(store, { text: { query: "NEEDLE", jobIds: [], pass: "result" } }, { limit: 1 });
    expect(hit!.taskId).toBe("lean");
    const window = (hit!.result as Record<string, unknown>).text as string;
    expect(window.length).toBeLessThanOrEqual(800);
    expect(window).toContain("the needle is here");
  });

  it("countWaitingByDeadline counts the waiting rows per stored deadline of a time", () => {
    store.upsert({ taskId: "d1", status: "scheduled", enqueuedAt: iso(NOW), region: "FR", deadline: iso(NOW + 3_600_000) });
    store.upsert({ taskId: "d2", status: "queued", enqueuedAt: iso(NOW), region: "FR", deadline: iso(NOW + 3_600_000) });
    store.upsert({ taskId: "d3", status: "scheduled", enqueuedAt: iso(NOW), region: "FR", deadline: "2026-11-02T10:00:00+01:00" });
    store.upsert({ taskId: "d4", status: "scheduled", enqueuedAt: iso(NOW), region: "FR", deadline: iso(NOW), deadlineKind: "quota_reset" });
    store.upsert({ taskId: "d5", status: "completed", enqueuedAt: iso(NOW), region: "FR", deadline: iso(NOW) });
    const got = new Map(countWaitingByDeadline(store).map((c) => [c.at, c.count]));
    expect(got.get(iso(NOW + 3_600_000))).toBe(2);
    expect(got.get("2026-11-02T10:00:00+01:00")).toBe(1);
    expect(got.has(iso(NOW))).toBe(false);
  });
});

describe("the summary's time reads, on every stored time form", () => {
  const NOW = Date.parse("2026-11-01T09:07:30.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const timesOf = (r: TaskRecord<unknown>) => ({ taskId: r.taskId, status: r.status, scheduledFor: r.scheduledFor, notBefore: r.notBefore, completedAt: r.completedAt });
  let dir: string;
  let store: TaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-reads-times-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    let n = 0;
    for (const value of times(NOW)) {
      for (const status of ["scheduled", "queued", "completed", "failed"] as TaskStatus[]) {
        const done = status === "completed" || status === "failed";
        store.upsert({
          taskId: `f${String(n).padStart(4, "0")}`,
          status,
          // Two time values share an enqueue time: each status has rows that tie on it.
          enqueuedAt: iso(NOW - 3_600_000 + Math.floor(n++ / 8) * 1000),
          region: "FR",
          ...(value === null ? {} : done ? { completedAt: value } : { scheduledFor: value }),
          ...(n % 3 === 0 && value !== null ? { notBefore: value } : {}),
        });
      }
    }
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("listTaskTimes returns the rows of list() in its order, with their times", () => {
    for (const status of ["scheduled", "queued", "completed", "failed"] as TaskStatus[]) {
      const planned = store.list({ status }).filter((r) => r.scheduledFor !== undefined);
      expect(listTaskTimes(store, { status, planned: true }), status).toEqual(planned.map(timesOf));
      for (const since of [iso(NOW - 86_400_000), iso(NOW), "2026-11-01", "not a date"]) {
        expect(listTaskTimes(store, { status, completedSince: since }), `${status} ${since}`).toEqual(store.list({ status, completedSince: since }).map(timesOf));
      }
    }
  });

  it("getTaskTimes returns the times get returns, in the order asked, unknown and repeated ids once", () => {
    const ids = ["f0009", "nope", "f0002", "f0009", "f0005"];
    expect(getTaskTimes(store, ids)).toEqual(["f0009", "f0002", "f0005"].map((id) => timesOf(store.get(id)!)));
    expect(getTaskTimes(store, [])).toEqual([]);
  });
});
