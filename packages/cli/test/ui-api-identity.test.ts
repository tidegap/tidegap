/**
 * The page server's narrowed reads (perf wave 2, U12) answer byte for byte
 * what 0.30.0 answered. Each request runs twice through the same handler:
 * on the store, and on a view of the same store whose reads are the 0.30.0
 * ones (every SQL bound dropped, counts as `list().length`, the parent
 * filter in JS, no limit cutoff), so the JS after the reads is shared and
 * only the reads differ. The ledgers mix statuses, read markers, ISO forms
 * of `enqueued_at` and `completed_at` (`Z`, `+00:00`, Python microseconds,
 * no fraction), ties at both, jobs, parents and series.
 *
 * The access rule (`server.ts`): every response of the page server, a
 * static file included, goes through the same token and origin checks
 * before any cached or narrowed path; the last cases pin that.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, DEFAULT_JOB_CAPS, mockGridFeed, TaskStore, type JobRecord, type TaskListFilter, type TaskRecord, type TaskStatus } from "@tidegap/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";

const NOW = Date.UTC(2026, 11, 7, 11, 7, 30);
const MIN = 60_000;
const STATUSES: TaskStatus[] = ["queued", "scheduled", "running", "submitted", "completed", "failed", "cancelled", "completed", "failed", "completed"];

/** An instant in one of the ISO forms a writer of some version stored. */
function render(ms: number, form: number): string {
  const iso = new Date(ms).toISOString();
  switch (form % 6) {
    case 5:
      // A zone west of UTC: the text sorts before the instant's UTC text.
      return `${new Date(ms - 5 * 3_600_000).toISOString().slice(0, 19)}-05:00`;
    case 1:
      return `${iso.slice(0, 19)}+00:00`;
    case 2:
      return `${iso.slice(0, 23)}456+00:00`;
    case 3:
      return `${iso.slice(0, 19)}Z`;
    case 4:
      // Another zone: the text is not the instant's UTC text.
      return `${new Date(ms + 2 * 3_600_000).toISOString().slice(0, 19)}+02:00`;
    default:
      return iso;
  }
}

function job(jobId: string, title: string): JobRecord {
  return {
    jobId,
    title,
    status: "active",
    cadence: { kind: "daily" },
    timeZone: "UTC",
    template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "files" },
    caps: { ...DEFAULT_JOB_CAPS },
    notify: "every_run",
    originHost: "cli",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    revision: 1,
    nextSeq: 1,
    consecutiveFailures: 0,
    retryUsed: 0,
  };
}

/** `n` tasks, newest last; every 4th enqueue time ties with the one before, every 6th completion too. */
function seed(store: TaskStore, n: number): void {
  for (let j = 0; j < 3; j++) store.insertJob(job(`job-${j}`, `Job title ${j}`));
  // `tx` is private: one transaction keeps the 20k seed fast.
  store["tx"](() => {
    let enq = NOW - n * 7 * MIN;
    let done = enq;
    for (let i = 0; i < n; i++) {
      if (i % 4 !== 0) enq += 7 * MIN;
      const status = STATUSES[(i * 7) % STATUSES.length]!;
      const finished = status === "completed" || status === "failed" || status === "cancelled";
      if (i % 6 !== 0) done = enq + ((i * 13) % 300) * MIN;
      const id = i % 11 === 0 ? `w~${i}` : `t-${String(i).padStart(5, "0")}`;
      const r: TaskRecord<unknown> = {
        taskId: id,
        status,
        enqueuedAt: render(enq, i),
        region: "FR",
        title: `task ${i}`,
        bodyJson: JSON.stringify({ type: "provider_call", provider: i % 9 === 0 ? "command" : "anthropic", model: "m", prompt: `p ${i}` }),
        scheduledFor: status === "scheduled" || status === "queued" ? render(NOW + ((i * 17) % 900) * MIN, i + 1) : undefined,
        completedAt: finished && i % 23 !== 0 ? render(done, i + 2) : undefined,
        error: status === "failed" ? `boom ${i}\nsecond line` : undefined,
        readAt: finished && i % 3 === 0 ? render(done + MIN, 0) : undefined,
        deadlineKind: i % 5 === 0 ? "quota_reset" : i % 7 === 0 ? "absolute" : undefined,
        jobId: i % 8 === 0 ? `job-${i % 3}` : i % 29 === 0 ? "job-missing" : undefined,
        parentTaskId: i % 13 === 5 ? "t-00004" : undefined,
        seriesId: i % 11 === 0 ? "w" : undefined,
        repeat: i % 11 === 0 ? "weekly" : undefined,
      };
      store.upsert(r);
    }
    // Pairs that finished at the same instant, a failed one enqueued first: 0.30.0 lists completed before failed.
    for (let k = 0; k < n / 50; k++) {
      const t = NOW - k * 37 * MIN;
      const pair = (id: string, status: TaskStatus, enqueued: number, form: number) =>
        store.upsert({ taskId: id, status, enqueuedAt: render(enqueued, 0), completedAt: render(t, form), region: "FR", title: id, error: status === "failed" ? "x" : undefined, bodyJson: "{}" });
      pair(`tie-f-${k}`, "failed", t - 9 * MIN, 0);
      pair(`tie-c-${k}`, "completed", t - 3 * MIN, 2);
    }
  });
}

/** The same store with the 0.30.0 reads: no SQL bound, counts from full lists, the parent filter in JS, no cutoff. */
function legacyView(store: TaskStore): TaskStore {
  const strip = (f?: TaskListFilter): TaskListFilter | undefined => {
    if (!f) return f;
    const { completedSince: _c, enqueuedSince: _e, parentTaskId: _p, ...rest } = f;
    return rest;
  };
  return new Proxy(store, {
    get(target, key, receiver) {
      if (key === "list") {
        return (f?: TaskListFilter) => {
          const rows = target.list(strip(f));
          return f?.parentTaskId ? rows.filter((r) => r.parentTaskId === f.parentTaskId) : rows;
        };
      }
      if (key === "countByStatus") {
        // Every status, whatever the caller asked: 0.30.0 counted each active status by its full list.
        return () => {
          const out: Partial<Record<TaskStatus, number>> = {};
          for (const r of target.list()) out[r.status] = (out[r.status] ?? 0) + 1;
          return out;
        };
      }
      if (key === "countUnread") return (f?: TaskListFilter) => target.list({ ...strip(f), unread: true }).length;
      if (key === "newestCutoff") return () => undefined;
      const v = Reflect.get(target, key, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** The ids of 0.30.0's `finished`, computed literally from full reads (its `buildSummary` code). */
function oldFinished(store: TaskStore, since: number): string[] {
  const after = [...store.list({ status: "completed" }), ...store.list({ status: "failed" })]
    .filter((r) => r.completedAt && Date.parse(r.completedAt) > since)
    .sort((a, b) => Date.parse(a.completedAt!) - Date.parse(b.completedAt!));
  const times = after.map((r) => Date.parse(r.completedAt!));
  let cut = times.length;
  if (times.length > 20) {
    cut = 20;
    while (cut > 0 && times[cut] === times[cut - 1]) cut--;
    if (cut === 0) {
      cut = 20;
      while (cut < times.length && times[cut] === times[cut - 1]) cut++;
    }
  }
  return after.slice(0, cut).reverse().map((r) => r.taskId);
}

function context(store: TaskStore, dbPath: string): ApiContext {
  return { store, dbPath, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown", now: () => new Date(NOW), canReply: true };
}

const LEDGERS = [0, 1_000, 20_000] as const;

describe.each(LEDGERS)("byte-identical answers on a %i-task ledger", (n) => {
  let dir: string;
  let store: TaskStore;
  let ctx: ApiContext;
  let legacy: ApiContext;
  let rows: TaskRecord<unknown>[];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-api-identity-"));
    const dbPath = join(dir, "queue.db");
    store = new TaskStore({ dbPath });
    seed(store, n);
    rows = store.list();
    ctx = context(store, dbPath);
    legacy = context(legacyView(store), dbPath);
  }, 120_000);
  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Both answers, as the bytes the server sends; also the rows each read returned. */
  async function both(path: string, query = ""): Promise<{ body: string; rowsNew: number; rowsOld: number }> {
    const count = (s: TaskStore) => {
      let total = 0;
      const list = s.list.bind(s);
      s.list = (f?: TaskListFilter) => {
        const out = list(f);
        total += out.length;
        return out;
      };
      return { done: () => ((s.list = list), total) };
    };
    const a = count(store);
    const fresh = await handleApi(ctx, "GET", path, new URLSearchParams(query));
    const rowsNew = a.done();
    const b = count(store);
    const old = await handleApi(legacy, "GET", path, new URLSearchParams(query));
    const rowsOld = b.done();
    expect(fresh.status, `${path}?${query}`).toBe(old.status);
    const body = JSON.stringify(fresh.body);
    expect(body, `${path}?${query}`).toBe(JSON.stringify(old.body));
    const since = new URLSearchParams(query).get("since");
    if (path === "/api/summary" && since !== null) {
      const finished = (fresh.body as { finished: Array<{ task_id: string }> }).finished.map((f) => f.task_id);
      expect(finished, `literal 0.30.0 finished, since ${since}`).toEqual(oldFinished(store, Date.parse(since)));
    }
    return { body, rowsNew, rowsOld };
  }

  const completions = () => rows.filter((r) => r.completedAt && (r.status === "completed" || r.status === "failed")).map((r) => r.completedAt!);

  it("summary without and with a cursor, at each boundary", async () => {
    await both("/api/summary");
    const cursors = [
      new Date(NOW - 3_600_000).toISOString(),
      new Date(NOW - 30 * 86_400_000).toISOString(),
      new Date(NOW + 86_400_000).toISOString(),
      "1970-01-01T00:00:00.000Z",
      // Exactly at a stored completion, in its own form and as its UTC instant.
      ...completions()
        .filter((_, i) => i % Math.max(1, Math.floor(completions().length / (n >= 20_000 ? 4 : 12))) === 0)
        .flatMap((c) => [c, new Date(Date.parse(c)).toISOString(), new Date(Date.parse(c) - 1).toISOString()]),
    ];
    for (const since of cursors) await both("/api/summary", `since=${encodeURIComponent(since)}`);
  }, 120_000);

  it("summary with a completed and a failed task finished at the same instant", async () => {
    const finished = rows.filter((r) => r.completedAt && (r.status === "completed" || r.status === "failed"));
    let pairs = 0;
    for (const a of finished) {
      const b = finished.find((x) => x.status !== a.status && x !== a && Date.parse(x.completedAt!) === Date.parse(a.completedAt!));
      if (!b) continue;
      await both("/api/summary", `since=${encodeURIComponent(new Date(Date.parse(a.completedAt!) - 1).toISOString())}`);
      if (++pairs >= (n >= 20_000 ? 3 : 10)) break;
    }
    if (n > 0) expect(pairs).toBeGreaterThan(0);
  }, 120_000);

  it("summary with more finished tasks than the cap, ties at the cap included", async () => {
    // From the oldest completion on: the cap and its tie rule decide the answer.
    const oldest = completions().sort((x, y) => Date.parse(x) - Date.parse(y))[0];
    if (oldest) {
      const { body } = await both("/api/summary", `since=${encodeURIComponent(new Date(Date.parse(oldest) - 1).toISOString())}`);
      expect((JSON.parse(body) as { finished: unknown[] }).finished.length).toBeGreaterThanOrEqual(Math.min(20, completions().length));
    }
  }, 120_000);

  it("task lists: every status set, limits at and around a tie edge, kind, unread, series", async () => {
    const sets = ["completed,failed,cancelled", "queued,scheduled,running,submitted", "completed", "failed,completed", "completed,completed", "cancelled", ""];
    // The 20k ledger runs the shapes the clients send; the smaller ones every combination.
    const limits = n >= 20_000 ? ["", "5", "1000"] : ["", "1", "3", "4", "5", "20", "333", "1000"];
    for (const status of sets) {
      for (const limit of limits) {
        const q = new URLSearchParams();
        if (status) q.set("status", status);
        if (limit) q.set("limit", limit);
        await both("/api/tasks", q.toString());
        for (const extra of [{ unread: "1" }, { kind: "quota_reset" }, { kind: "absolute" }, { series: "w" }] as Record<string, string>[]) {
          await both("/api/tasks", new URLSearchParams({ ...Object.fromEntries(q), ...extra }).toString());
        }
      }
    }
  }, 300_000);

  it("a limit whose cutoff falls on tied enqueue times keeps the same rows", async () => {
    const finished = rows.filter((r) => ["completed", "failed", "cancelled"].includes(r.status));
    const sorted = [...finished].sort((a, b) => b.enqueuedAt.localeCompare(a.enqueuedAt));
    for (let k = 1; k < Math.min(sorted.length, 60); k++) {
      if (sorted[k]!.enqueuedAt.slice(0, 19) === sorted[k - 1]!.enqueuedAt.slice(0, 19)) {
        await both("/api/tasks", `status=completed,failed,cancelled&limit=${k}`);
      }
    }
  }, 120_000);

  it("the page's finished list reads at most the limit plus its ties", async () => {
    const { rowsNew, rowsOld } = await both("/api/tasks", "status=completed,failed,cancelled&limit=1000");
    if (n === 20_000) {
      expect(rowsOld).toBeGreaterThan(10_000);
      expect(rowsNew).toBeLessThanOrEqual(1_010);
    }
  }, 120_000);

  it("details: with children, with a parent, of a job run, of a series; the series route", async () => {
    const ids = ["t-00004", "t-00005", "t-00008", "w~0", "t-00018", "nope"].filter((id) => id === "nope" || rows.some((r) => r.taskId === id));
    for (const id of ids) {
      const { body } = await both(`/api/tasks/${id}`);
      // The 0.30.0 read of the children, literally: every row, then the parent filter.
      const children = (JSON.parse(body) as { children?: Array<{ task_id: string }> }).children?.map((c) => c.task_id);
      if (id !== "nope") expect(children).toEqual(store.list().filter((c) => c.parentTaskId === id).map((c) => c.taskId));
    }
    if (rows.some((r) => r.seriesId === "w")) await both("/api/series/w");
  }, 120_000);

  it("summary reads only open rows and the rows finished since a day before the cursor", async () => {
    if (n !== 20_000) return;
    const { rowsNew, rowsOld } = await both("/api/summary", `since=${encodeURIComponent(new Date(NOW - 3_600_000).toISOString())}`);
    const open = rows.filter((r) => r.status === "queued" || r.status === "scheduled").length;
    const recent = rows.filter((r) => (r.status === "completed" || r.status === "failed") && r.completedAt && r.completedAt >= new Date(NOW - 3_600_000 - 86_400_000).toISOString()).length;
    expect(rowsOld).toBeGreaterThan(15_000);
    expect(rowsNew).toBeLessThanOrEqual(open + recent);
  }, 120_000);
});

/**
 * The released 0.32.0 answers, as a digest and a length per request (redesign
 * KTD6): the old routes answer a caller that does not ask for the new fields
 * byte for byte as 0.32.0 did, and `/api/summary` keeps its 0.32.0 fields in
 * their order, with the new ones after them. `TIDEGAP_RECORD_GOLDEN=1`
 * rewrites the files; they were recorded on the 0.32.0 code.
 */
const GOLDEN_DIR = join(import.meta.dirname, "fixtures", "api-golden-0.32.0");
/** Keys `states=1` adds to a job of `/api/jobs` and `/api/jobs/<id>`, in this order, after its 0.32.0 keys. */
const JOB_STATES_KEYS: readonly string[] = ["action_states", "group", "status_line"];
/** Keys `/api/summary` gained after 0.32.0; a client that knows none of them sees the 0.32.0 answer. */
const SUMMARY_NEW_KEYS = ["needs_you", "badge", "tooltip", "lines", "menu_bar", "notices"];

const GOLDEN_REQUESTS: readonly string[] = [
  "/api/summary",
  `/api/summary?since=${encodeURIComponent(new Date(NOW - 3_600_000).toISOString())}`,
  `/api/summary?since=${encodeURIComponent(new Date(NOW - 30 * 86_400_000).toISOString())}`,
  "/api/summary?since=1970-01-01T00%3A00%3A00.000Z",
  "/api/tasks",
  "/api/tasks?status=queued,scheduled,running,submitted",
  "/api/tasks?status=completed,failed,cancelled&limit=1000",
  "/api/tasks?status=completed&limit=5",
  "/api/tasks?unread=1",
  "/api/tasks?kind=quota_reset",
  "/api/tasks?series=w",
  "/api/tasks/t-00004",
  "/api/tasks/t-00005",
  "/api/tasks/t-00008",
  "/api/tasks/w~0",
  "/api/tasks/nope",
  "/api/series/w",
  "/api/jobs",
  "/api/jobs?status=active,paused,removed,ended",
  "/api/jobs/job-0",
  "/api/status",
];

function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The 0.32.0 part of an answer: `/api/summary` without the keys added later. */
function releasedPart(path: string, body: unknown): string {
  if (!path.startsWith("/api/summary") || !body || typeof body !== "object") return JSON.stringify(body);
  const rest = { ...(body as Record<string, unknown>) };
  for (const key of SUMMARY_NEW_KEYS) delete rest[key];
  return JSON.stringify(rest);
}

describe.each(LEDGERS)("the 0.32.0 answers on a %i-task ledger", (n) => {
  let dir: string;
  let store: TaskStore;
  let ctx: ApiContext;
  const zone = process.env.TZ;

  beforeAll(() => {
    // `later_options` follow the local zone: the answers were recorded in UTC.
    process.env.TZ = "UTC";
    dir = mkdtempSync(join(tmpdir(), "tidegap-api-golden-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    seed(store, n);
    // A fixed path: `/api/status` names it, and no answer may carry the temp dir.
    // The forecast at the seed's "now", so the clean window does not follow the wall clock.
    ctx = { ...context(store, ":memory:"), feed: mockGridFeed(() => new Date(NOW)), jobSecretNames: () => [] };
  }, 120_000);
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("every old route answers as 0.32.0 did, without the new parameters", async () => {
    const file = join(GOLDEN_DIR, `ledger-${n}.json`);
    const got: Record<string, { status: number; bytes: number; sha256: string }> = {};
    for (const request of GOLDEN_REQUESTS) {
      const url = new URL(request, "http://x");
      const res = await handleApi(ctx, "GET", url.pathname, url.searchParams);
      const text = releasedPart(url.pathname, res.body);
      got[request] = { status: res.status, bytes: Buffer.byteLength(text), sha256: digestOf(text) };
    }
    if (process.env.TIDEGAP_RECORD_GOLDEN === "1") {
      mkdirSync(GOLDEN_DIR, { recursive: true });
      writeFileSync(file, `${JSON.stringify(got, null, 2)}\n`);
    }
    const golden = JSON.parse(readFileSync(file, "utf8")) as typeof got;
    for (const request of GOLDEN_REQUESTS) expect([request, got[request]]).toEqual([request, golden[request]]);
  }, 300_000);
});

/**
 * The same, on the paths the first set leaves out: a server with readiness
 * (ready, and not ready with every problem) and a Claude limit reading, jobs
 * in every state, and the detail of a task in every status. Recorded on the
 * 0.32.0 code like the first set.
 */
describe("the 0.32.0 answers with readiness, a Claude limit and every job state", () => {
  let dir: string;
  let store: TaskStore;
  let base: ApiContext;
  const zone = process.env.TZ;
  const details: string[] = [];

  /** Ready: the service checked a minute ago. Not ready: no service, a long run, a runner missing. */
  const READINESS = {
    ready: () => assessReadiness({ daemon: "loaded", lastTickAt: new Date(NOW - MIN).toISOString(), runners: null, pendingByProvider: {}, now: new Date(NOW) }),
    notReady: () =>
      assessReadiness({
        daemon: "not_installed",
        lastTickAt: null,
        runners: { source: "snapshot", providers: ["claude-code"], unknown: [] },
        pendingByProvider: { anthropic: 4, openai: 1 },
        oldestRun: { taskId: "t-00002", startedAt: new Date(NOW - 95 * MIN).toISOString() },
        now: new Date(NOW),
      }),
  } as const;
  const usage = async () =>
    ({
      claude: { status: "ok", source: "statusline", stale: false, scoped: [], five_hour: { pct: 72.4, resets_at: new Date(NOW + 200 * MIN).toISOString() }, seven_day: { pct: 31, resets_at: new Date(NOW + 3 * 86_400_000).toISOString() } },
    }) as unknown as Awaited<ReturnType<NonNullable<ApiContext["usage"]>>>;

  beforeAll(() => {
    process.env.TZ = "UTC";
    dir = mkdtempSync(join(tmpdir(), "tidegap-api-golden-full-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    seed(store, 1_000);
    store.insertJob({ ...job("job-paused", "Paused job"), status: "paused", pauseReason: "3 failures", consecutiveFailures: 3, lastTaskId: "t-00005" });
    store.insertJob({ ...job("job-ended", "Ended job"), status: "ended", endedAt: new Date(NOW - 86_400_000).toISOString(), endReason: "count", runsLeft: 0 });
    store.insertJob({ ...job("job-removed", "Removed job"), status: "removed" });
    store.insertJob({ ...job("job-corrupt", "Corrupt job"), status: "paused", pauseReason: "corrupt template" });
    // The first task of each status, so every status has a pinned detail.
    const seen = new Set<string>();
    for (const r of store.list()) {
      if (seen.has(r.status)) continue;
      seen.add(r.status);
      details.push(`/api/tasks/${encodeURIComponent(r.taskId)}`);
    }
    base = { ...context(store, ":memory:"), feed: mockGridFeed(() => new Date(NOW)), jobSecretNames: () => [], usage };
  }, 120_000);
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("every old route answers as 0.32.0 did, ready and not ready", async () => {
    const file = join(GOLDEN_DIR, "ledger-1000-full.json");
    const requests = [
      "/api/summary",
      `/api/summary?since=${encodeURIComponent(new Date(NOW - 3_600_000).toISOString())}`,
      "/api/status",
      "/api/jobs?status=active,paused,removed,ended",
      "/api/jobs/job-paused",
      "/api/jobs/job-ended",
      "/api/jobs/job-corrupt",
      "/api/jobs/job-removed",
      "/api/jobs/job-0/history",
      ...details,
    ];
    expect(details.length).toBe(7);
    const got: Record<string, { status: number; bytes: number; sha256: string }> = {};
    for (const [name, readiness] of Object.entries(READINESS)) {
      const ctx: ApiContext = { ...base, readiness: async () => readiness() };
      for (const request of requests) {
        const url = new URL(request, "http://x");
        const res = await handleApi(ctx, "GET", url.pathname, url.searchParams);
        const text = releasedPart(url.pathname, res.body);
        got[`${name} ${request}`] = { status: res.status, bytes: Buffer.byteLength(text), sha256: digestOf(text) };
      }
    }
    if (process.env.TIDEGAP_RECORD_GOLDEN === "1") writeFileSync(file, `${JSON.stringify(got, null, 2)}\n`);
    const golden = JSON.parse(readFileSync(file, "utf8")) as typeof got;
    expect(Object.keys(got)).toEqual(Object.keys(golden));
    for (const key of Object.keys(got)) expect([key, got[key]]).toEqual([key, golden[key]]);
  }, 300_000);

  it("with states=1 a job answer is the 0.32.0 answer plus only the keys states=1 adds, after the old ones", async () => {
    const golden = JSON.parse(readFileSync(join(GOLDEN_DIR, "ledger-1000-full.json"), "utf8")) as Record<string, { status: number; bytes: number; sha256: string }>;
    const ctx: ApiContext = { ...base, readiness: async () => READINESS.ready() };
    const requests = ["/api/jobs?status=active,paused,removed,ended", "/api/jobs/job-paused", "/api/jobs/job-ended", "/api/jobs/job-corrupt", "/api/jobs/job-removed"];
    for (const request of requests) {
      const url = new URL(request, "http://x");
      const plain = (await handleApi(ctx, "GET", url.pathname, url.searchParams)).body as Record<string, unknown>;
      url.searchParams.set("states", "1");
      const res = await handleApi(ctx, "GET", url.pathname, url.searchParams);
      const body = res.body as Record<string, unknown>;
      const pairs: [Record<string, unknown>, Record<string, unknown>][] = Array.isArray(body.jobs)
        ? (body.jobs as Record<string, unknown>[]).map((j, i) => [j, (plain.jobs as Record<string, unknown>[])[i]!])
        : [[body, plain]];
      const released = pairs.map(([withStates, without]) => {
        // The allow-list, in its order, after every 0.32.0 key.
        expect([request, Object.keys(withStates)]).toEqual([request, [...Object.keys(without), ...JOB_STATES_KEYS]]);
        return Object.fromEntries(Object.entries(withStates).filter(([k]) => !JOB_STATES_KEYS.includes(k)));
      });
      const text = JSON.stringify(Array.isArray(body.jobs) ? { ...body, jobs: released } : released[0]);
      expect([request, { status: res.status, bytes: Buffer.byteLength(text), sha256: digestOf(text) }]).toEqual([request, golden[`ready ${request}`]]);
    }
  }, 120_000);
});

describe("access: every short-cut path checks the token first", () => {
  const TOKEN = "identity-page-token-0123456789";
  let dir: string;
  let ui: UiServer;
  let ext: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-api-access-"));
    const assetDir = join(dir, "ui");
    mkdirSync(assetDir);
    writeFileSync(join(assetDir, "index.html"), "<!doctype html><title>tidegap</title>");
    writeFileSync(join(assetDir, "app.js"), "export {};\n".repeat(200));
    const registry = new ClientRegistry(dir);
    ext = registry.add({ name: "Chrome", kind: "extension" }).token;
    ui = await startUiServer({ token: TOKEN, dbPath: join(dir, "queue.db"), stateDir: dir, assetDir, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown" });
  });
  afterAll(async () => {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("the narrowed API routes answer 401 without a token or with a wrong one, before any read", async () => {
    for (const path of ["api/summary?since=2026-12-07T00:00:00.000Z", "api/tasks?status=completed&limit=5", "api/tasks/t-1", "api/series/w", "api/events"]) {
      for (const auth of [undefined, "Bearer nope", `Bearer ${TOKEN}x`, `bearer ${TOKEN}`]) {
        const res = await fetch(`${ui.url}${path}`, { headers: auth ? { authorization: auth } : {} });
        expect([path, auth, res.status]).toEqual([path, auth, 401]);
        expect(await res.text()).toBe('{"error":"unauthorized"}');
      }
    }
  });

  it("a cached static file: never to an extension origin or a foreign origin, whatever the token or encoding", async () => {
    const gzip = { "accept-encoding": "gzip" };
    // Warm the cache and its gzip copy first.
    expect((await fetch(`${ui.url}app.js`, { headers: gzip })).status).toBe(200);
    for (const headers of [
      { ...gzip, origin: "chrome-extension://abcdefghijklmnop", authorization: `Bearer ${ext}` },
      { ...gzip, origin: "chrome-extension://abcdefghijklmnop", authorization: `Bearer ${TOKEN}` },
      { ...gzip, origin: "https://evil.example" },
      { ...gzip, origin: "null" },
    ]) {
      const res = await fetch(`${ui.url}app.js`, { headers });
      expect(res.status).toBe(403);
      expect(res.headers.get("content-encoding")).toBeNull();
    }
  });
});
