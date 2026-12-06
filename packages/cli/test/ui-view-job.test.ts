/**
 * The job pane view (redesign U25): `GET /api/view/job/<id>` answers one
 * job's state, facts, acts and its runs: a page of 20, the count and the
 * grams of all of them, and older pages by cursor. Shot clock: Sat 5 Dec
 * 2026 11:40 in Paris.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, mockGridFeed, TaskStore, type Readiness } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { retryIdOf } from "../src/ui/views/job.js";
import { jobRecord, run } from "./fixtures/view-jobs.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();
const paris = (local: string) => Date.parse(`${local}+01:00`);

function ready(now: number): Readiness {
  return assessReadiness({ daemon: "loaded", lastTickAt: iso(now - MIN), runners: null, pendingByProvider: {}, now: new Date(now) });
}

describe("GET /api/view/job/<id>", () => {
  let dir: string;
  let store: TaskStore;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-job-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    ctx = {
      store,
      dbPath: join(dir, "queue.db"),
      feed: mockGridFeed(() => new Date(T0)),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(T0),
      readiness: async () => ready(T0),
      caller: "page",
      jobSecretNames: () => [],
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = async (id: string, query = "", c: ApiContext = ctx) => handleApi(c, "GET", `/api/view/job/${encodeURIComponent(id)}`, new URLSearchParams(`tz=Europe/Paris${query}`));
  const view = async (id: string, query = "", c?: ApiContext) => (await get(id, query, c)).body as Record<string, any>;

  /** 214 finished runs (each 0.1 g, every tenth failed and retried), and a planned one. */
  function seed214(): void {
    for (let i = 1; i <= 214; i++) {
      const at = paris("2026-12-05T03:00:00") - (214 - i) * 24 * HOUR;
      const failed = i % 10 === 0;
      store.upsert(
        run(`wd~${i}`, "wd", {
          status: failed ? "failed" : "completed",
          enqueuedAt: iso(at - HOUR),
          completedAt: iso(at),
          deadline: iso(at + HOUR),
          error: failed ? "exit 2" : undefined,
          result: failed ? undefined : { text: `Run ${i} said this.` },
          receipt: failed ? undefined : ({ estimatedCarbonGCo2: 0.2 } as never),
        }),
      );
      if (failed) store.upsert(run(`wd~${i}r`, "wd", { status: "completed", enqueuedAt: iso(at + 1), completedAt: iso(at + 90 * MIN), receipt: { estimatedCarbonGCo2: 0.2 } as never }));
    }
    store.upsert(run("wd~215", "wd", { enqueuedAt: iso(T0 - HOUR), scheduledFor: iso(paris("2026-12-07T03:00:00")) }));
    store.insertJob(jobRecord("wd", "Weekly digest", { pendingTaskId: "wd~215", lastTaskId: "wd~214", lastOutcome: "ok", nextSeq: 216 }));
  }

  it("a job with 214 runs and retries answers 20 of them, their count and grams in all, and pages to the end", async () => {
    seed214();
    let listed = 0;
    const counted = Object.create(store) as TaskStore;
    counted.listJobRuns = (jobId, opts) => {
      const rows = store.listJobRuns(jobId, opts);
      listed += rows.length;
      return rows;
    };
    counted.list = () => {
      throw new Error("the pane must not read every run of the job");
    };
    const body = await view("wd", "", { ...ctx, store: counted });
    // 214 + 21 retries = 235 finished runs, 214 of them with 0.2 g.
    expect(body.runs.title).toBe("Runs · 235 · 42.8 g CO₂e in all");
    expect(body.runs.items).toHaveLength(20);
    expect(listed).toBe(20);
    expect(body.runs.live).toMatchObject({ label: "Planned", text: "Mon 03:00" });
    expect(body.runs.more).toMatchObject({ label: "Show 20 older", line: "215 older runs" });
    expect(body.runs.items[0]).toMatchObject({ outcome: "ok", when: "03:00", grams: "0.2 g", receipt: true, said: "Run 214 said this.", note: null });
    const failed = body.runs.items.find((r: any) => r.outcome === "failed");
    expect(failed.note).toBe("retried 04:30 ✓");
    expect(body.run_now_toast).toBe("“Weekly digest” runs once more within 5 minutes. Its planned run Mon 03:00 stays.");
    expect(body.action_states).toMatchObject({ edit: { allowed: true }, pause: { allowed: true }, run_now: { allowed: true }, remove: { allowed: true } });
    expect(body.action_states.remove.confirm.body).toBe("Its waiting run is cancelled. Its 235 finished runs stay in the Journal. This cannot be undone.");
    // A question only where an act cannot be undone: Remove asks; Pause, Run now and Edit do not.
    expect(Object.keys(body.action_states).filter((k) => "confirm" in body.action_states[k])).toEqual(["remove"]);
    // Every view answer ends with the router's `as_of`.
    expect(body.as_of).toBe("11:40");
    const ids = new Set<string>(body.runs.items.map((r: any) => r.task_id));
    let more = body.runs.more;
    let pages = 1;
    while (more) {
      const next = (await view("wd", `&cursor=${more.cursor}`)).runs;
      for (const r of next.items) ids.add(r.task_id);
      more = next.more;
      pages++;
    }
    expect([ids.size, pages]).toEqual([235, 12]);
    expect((await get("wd", "&cursor=nope")).status).toBe(400);
  });

  it("at 5,000 runs the pane still reads one page of 20 and counts every run and gram exactly", async () => {
    for (let i = 1; i <= 5000; i++) {
      const at = T0 - (5001 - i) * 6 * HOUR;
      store.upsert(run(`big~${i}`, "big", { status: i % 7 === 0 ? "cancelled" : "completed", enqueuedAt: iso(at - HOUR), completedAt: iso(at), receipt: i % 7 === 0 ? undefined : ({ actualCarbonGCo2: 0.013 } as never) }));
    }
    store.insertJob(jobRecord("big", "Every six hours", { cadence: { kind: "hours", every: 6 }, window: undefined, lastTaskId: "big~5000", lastOutcome: "ok" }));
    let listed = 0;
    const counted = Object.create(store) as TaskStore;
    counted.listJobRuns = (jobId, opts) => {
      const rows = store.listJobRuns(jobId, opts);
      listed += rows.length;
      return rows;
    };
    counted.list = () => {
      throw new Error("the pane must not read every run of the job");
    };
    const body = await view("big", "", { ...ctx, store: counted });
    // 4,286 completed runs of 0.013 g: 55.718 g, rounded once.
    expect(body.runs.title).toBe("Runs · 5,000 · 55.7 g CO₂e in all");
    expect([body.runs.items.length, listed]).toEqual([20, 20]);
    expect(body.runs.more).toMatchObject({ label: "Show 20 older", line: "4,980 older runs" });
  });

  it("no runs yet: the first planned run; a removed job; an unknown one", async () => {
    store.upsert(run("n~1", "n", { scheduledFor: iso(paris("2026-12-07T03:00:00")) }));
    store.insertJob(jobRecord("n", "New job", { pendingTaskId: "n~1", cadence: { kind: "weekdays" } }));
    const fresh = await view("n");
    expect(fresh.runs).toMatchObject({ title: "Runs", count: 0, items: [], more: null, empty: "No runs yet. The first run is planned Mon 03:00." });
    expect(fresh.guarantee).toBe("Runs every weekday between 00:00 and 08:00, at the cleanest hour.");
    expect(fresh.facts.map((f: any) => f.label)).toEqual(["Repeats", "Next run", "Runs on", "Folder", "Tell me"]);
    store.insertJob(jobRecord("gone", "Old job", { status: "removed" }));
    const gone = await view("gone");
    expect([gone.state, gone.line.text, gone.action_states]).toEqual(["removed", "This job does not exist any more.", {}]);
    const missing = await get("job-none");
    expect([missing.status, (missing.body as any).text]).toEqual([404, "This job does not exist any more."]);
  });

  it("a running run: Run now is grey with its reason; the command shows only to a caller that may edit jobs", async () => {
    store.upsert(run("c~1", "c", { status: "running" }));
    store.insertJob(jobRecord("c", "Disk check", { template: { runner: "command", command: "df -h /", secrets: [] }, pendingTaskId: "c~1" }));
    const body = await view("c");
    expect(body.state).toBe("running");
    expect(body.runs.live).toMatchObject({ label: "Running", text: "running now" });
    expect(body.action_states.run_now).toEqual({ allowed: false, reason: "A run is running now" });
    expect(body.run_now_toast).toBeNull();
    expect(body.command.text).toBe("df -h /");
    const reader = await view("c", "", { ...ctx, canAuthorJobs: false });
    expect(reader.command).toBeNull();
    expect(Object.keys(reader.action_states)).toEqual(["pause", "run_now"]);
  });

  it("a job's title, prompt, command and folder come without bidirectional overrides or line separators", async () => {
    const evil = "Nightly\u202Ereport\u2066x\u2069\u2028end";
    store.upsert(run("c~1", "c", { scheduledFor: iso(paris("2026-12-07T03:00:00")) }));
    store.insertJob(jobRecord("c", evil, { template: { runner: "command", command: `echo a\u202E\nls\u2029`, secrets: [], cwd: "/tmp/\u202Edir" }, pendingTaskId: "c~1" }));
    store.insertJob(jobRecord("p", evil, { template: { runner: "prompt", prompt: `Sum\u202Emarize\nthe\u2028inbox`, provider: "claude-code", tools: "none" } }));
    const text = JSON.stringify([await view("c"), await view("p")]);
    for (const ch of ["\u202E", "\u2066", "\u2069", "\u2028", "\u2029"]) expect(text.includes(ch), ch).toBe(false);
    const c = await view("c");
    expect(c.title).toBe("Nightlyreportx end");
    expect(c.command.text).toBe("echo a\nls\n");
    const list = (await handleApi(ctx, "GET", "/api/view/jobs", new URLSearchParams("tz=Europe/Paris"))).body;
    for (const ch of ["\u202E", "\u2066", "\u2028"]) expect(JSON.stringify(list).includes(ch), ch).toBe(false);
  });

  it("names the retry of each run", () => {
    expect(["j~5", "j~5r", "j~5r2", "j~5x", "j~5xr", "bad"].map(retryIdOf)).toEqual(["j~5r", "j~5r2", "j~5r3", "j~5xr", "j~5xr2", null]);
  });
});
