/**
 * `notices` of `GET /api/summary` (redesign U38): the Mac app's notifications,
 * worded by the server. `TIDEGAP_NOTICE_FIXTURE_DIR=<dir>` writes the answers
 * the app's tests read (TidegapKit `Fixtures/summary-notices*.json`).
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, Scheduler, TaskStore, type GridFeed, type GridForecastEntry, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import type { Notices } from "../src/ui/views/notices.js";
import { jobRecord } from "./fixtures/view-jobs.js";

const at = (hhmm: string) => new Date(`2026-12-05T${hhmm}:00.000Z`);

/** Clean hours 14:00–17:00 UTC, the rest average. */
const feed: GridFeed = {
  source: "mock",
  fetchForecast: async (region: string) => {
    const entries: GridForecastEntry[] = Array.from({ length: 24 }, (_, h) => ({
      datetime: new Date(Date.UTC(2026, 11, 5, h)).toISOString(),
      carbonIntensityGCo2PerKwh: h >= 14 && h < 17 ? 90 : 300,
      band: h >= 14 && h < 17 ? "clean" : "average",
    }));
    return { region, source: "mock", generatedAt: at("00:00").toISOString(), entries } as never;
  },
};

const prompt = (provider: string, model = "m") => JSON.stringify({ type: "provider_call", provider, model, prompt: "p" });
const command = JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "./report.sh", cwd: "~", secrets: [] } });

describe("GET /api/summary notices", () => {
  let dir: string;
  let store: TaskStore;
  let now: Date;
  let ctx: ApiContext;

  const row = (id: string, title: string, extra: Partial<TaskRecord<unknown>>): TaskRecord<unknown> => ({
    taskId: id,
    status: "completed",
    enqueuedAt: at("01:00").toISOString(),
    region: "FR",
    title,
    bodyJson: prompt("anthropic"),
    ...extra,
  });

  async function notices(name: string | null, query = `since=${at("09:00").toISOString()}&tz=Europe/London`): Promise<Notices> {
    const res = await handleApi(ctx, "GET", "/api/summary", new URLSearchParams(query));
    expect(res.status).toBe(200);
    const out = process.env.TIDEGAP_NOTICE_FIXTURE_DIR;
    if (out && name) writeFileSync(join(out, `summary-notices-${name}.json`), `${JSON.stringify(res.body, null, 2)}\n`);
    return (res.body as { notices: Notices }).notices;
  }

  /** The four notifications of the `mac-notifications` mockup, and a failed command task. */
  function seed(jobStatus: "active" | "paused" = "active"): void {
    store.upsert(row("done", "Release notes draft for River Studio 2.4", { completedAt: at("09:50").toISOString(), result: { text: "Draft ready: 2.4 adds offline sync.\nShould the breaking change go first?" } }));
    store.upsert(row("fail", "Summarize the unread review comments", { status: "failed", bodyJson: prompt("openai", "gpt-5"), completedAt: at("09:40").toISOString(), error: "429 Rate limit reached for requests per min" }));
    store.upsert(row("cmd", "Rotate the logs", { status: "failed", bodyJson: command, completedAt: at("09:30").toISOString(), error: "command exited with code 1" }));
    store.upsert(row("nr~1", "Nightly report", { status: "failed", bodyJson: command, jobId: "nr", completedAt: at("09:20").toISOString(), error: "command exited with code 2" }));
    store.upsert(row("nr~2", "Nightly report", { status: "scheduled", bodyJson: command, jobId: "nr", scheduledFor: at("05:42").toISOString().replace("05T", "06T") }));
    store.insertJob(jobRecord("nr", "Nightly report", { template: { runner: "command", command: "./report.sh", secrets: [], cwd: "~" }, pendingTaskId: "nr~2", lastTaskId: "nr~1", lastOutcome: "failed", status: jobStatus }));
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-summary-notices-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    now = at("10:00");
    ctx = { store, dbPath: join(dir, "queue.db"), feed, defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown", now: () => now };
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("comes last, after menu_bar; the older fields keep their order", async () => {
    const res = await handleApi(ctx, "GET", "/api/summary", new URLSearchParams());
    const keys = Object.keys(res.body as object);
    expect(keys.slice(-2)).toEqual(["menu_bar", "notices"]);
  });

  it("words the mockup's notifications: completed, failed with Retry and Open, a job run with Open, the clean window", async () => {
    seed();
    const n = await notices("day");
    expect(n.tasks.map((t) => t.task_id)).toEqual(["done", "fail", "cmd", "nr~1"]);
    const [done, fail, cmd, job] = n.tasks;
    expect(done).toEqual({
      task_id: "done",
      kind: "task_completed",
      title: "Task completed",
      subtitle: "Release notes draft for River Studio 2.4",
      body: "Draft ready: 2.4 adds offline sync.",
      open: "agenda/task/done",
      actions: [],
      read: false,
    });
    expect(fail).toEqual({
      task_id: "fail",
      kind: "task_failed",
      title: "Task failed",
      subtitle: "Summarize the unread review comments",
      body: fail!.body,
      open: "agenda/task/fail",
      actions: [
        { id: "retry", title: "Retry", send: { method: "POST", path: "/api/tasks/fail/retry" } },
        { id: "open", title: "Open", open: "agenda/task/fail" },
      ],
      read: false,
    });
    expect(fail!.body).toBe("OpenAI refused the request: too many requests this minute.");
    // A command task runs its command again on Retry: the page asks first, the notification only opens.
    expect(cmd!.actions).toEqual([{ id: "open", title: "Open", open: "agenda/task/cmd" }]);
    expect(cmd!.kind).toBe("task_failed");
    expect(job).toMatchObject({ kind: "job_run_failed", title: "Job run failed", subtitle: "Nightly report", actions: [{ id: "open", title: "Open", open: "agenda/task/nr~1" }] });
    expect(job!.body).toBe("The command stopped with exit code 2. The job tries again at Sun 05:42.");
    expect(n.clean_window).toEqual({ title: "Clean window now", body: "Clean grid 14:00–17:00 · FR. Waiting tasks can run." });
  });

  it("the Retry it offers is accepted by the real route", async () => {
    seed();
    const send = (await notices(null)).tasks[1]!.actions[0]!.send!;
    const scheduler = new Scheduler({ dbPath: join(dir, "queue.db"), feed: mockGridFeed(), eager: false, signing: false });
    onTestFinished(() => scheduler.shutdown());
    const res = await handleApi({ ...ctx, scheduler }, send.method, send.path, new URLSearchParams(), {});
    expect(res.status).toBe(200);
  });

  it("read: true for an outcome opened on the page or in the extension", async () => {
    seed();
    store.markRead("fail");
    const n = await notices("read");
    expect(n.tasks.find((t) => t.task_id === "fail")!.read).toBe(true);
    expect(n.tasks.find((t) => t.task_id === "done")!.read).toBe(false);
  });

  it("an extension caller gets no notices; the Mac app and the page do", async () => {
    seed();
    const query = new URLSearchParams(`since=${at("09:00").toISOString()}&tz=Europe/London`);
    for (const caller of ["macos", "page", undefined] as const) {
      const res = await handleApi({ ...ctx, caller }, "GET", "/api/summary", query);
      expect((res.body as { notices?: Notices }).notices?.tasks.length, String(caller)).toBe(4);
    }
    const ext = await handleApi({ ...ctx, caller: "extension" }, "GET", "/api/summary", query);
    expect(ext.status).toBe(200);
    expect(ext.body).not.toHaveProperty("notices");
    // The extension's summary holds what its popup reads: the badge, not the Mac menu bar.
    expect(ext.body).toHaveProperty("badge");
    expect(ext.body).not.toHaveProperty("menu_bar");
  });

  it("a job run whose job has no planned run says only its cause; a paused job too", async () => {
    seed("paused");
    const job = (await notices(null)).tasks.find((t) => t.task_id === "nr~1")!;
    expect(job.body).not.toMatch(/tries again/);
    expect(job.body).toBeTruthy();
  });

  it("titles are plain text, cut at 300; a long cause is cut at the line limit", async () => {
    store.upsert(row("long", `<b>${"x".repeat(400)}</b>‮`, { status: "failed", completedAt: at("09:10").toISOString(), error: "y".repeat(900) }));
    const t = (await notices(null)).tasks[0]!;
    expect(t.subtitle.length).toBe(300);
    expect(t.subtitle.endsWith("…")).toBe(true);
    expect(t.subtitle).not.toMatch(/‮/);
    expect(t.body!.length).toBeLessThanOrEqual(201);
  });

  it("no since: no task notices; a begun window or a fallback hour: no clean notice", async () => {
    seed();
    expect((await notices(null, "tz=Europe/London")).tasks).toEqual([]);
    now = at("15:00");
    expect((await notices(null, "tz=Europe/London")).clean_window).toBeNull();
  });
});
