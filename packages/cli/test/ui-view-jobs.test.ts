/**
 * The Jobs list view (redesign U24): `GET /api/view/jobs` answers the jobs
 * grouped by health with the design's lines, one rule for "a job needs you"
 * shared with the sidebar count and the Agenda's jobs line, and
 * `status_line` on `/api/jobs?states=1`. Time is injected: the shot clock's
 * Sat 5 Dec 2026 11:40 in Paris.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { assessReadiness, mockGridFeed, TaskStore, type Readiness } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { jobRecord, run } from "./fixtures/view-jobs.js";

/** The tasks the views ask for by id, counted where they call the read. */
const reads = vi.hoisted(() => ({ gets: 0 }));
vi.mock("@tidegap/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@tidegap/core")>();
  return {
    ...core,
    getMany: (...args: Parameters<typeof core.getMany>) => {
      reads.gets += args[1].length;
      return core.getMany(...args);
    },
  };
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i, /\bnull\b/, /\bundefined\b/, /NaN/];
/** Sat 5 Dec 2026, 11:40 in Paris: the shot clock. */
const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();
const paris = (local: string) => Date.parse(`${local}+01:00`);
const SECRET_LINE = "curl -H 'Authorization: Bearer s3cr3t-value' https://example.invalid";

function ready(now: number): Readiness {
  return assessReadiness({ daemon: "loaded", lastTickAt: iso(now - MIN), runners: null, pendingByProvider: {}, now: new Date(now) });
}

/** Every string in an answer, keys excluded. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => (["job_id", "cursor", "state", "group", "id", "key", "tz", "version", "generated_at", "copy"].includes(k) ? undefined : strings(x, out)));
  return out;
}

describe("GET /api/view/jobs", () => {
  let dir: string;
  let store: TaskStore;
  let now: number;
  let ctx: ApiContext;
  let secrets: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-jobs-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    now = T0;
    secrets = ["CAL_TOKEN"];
    ctx = {
      store,
      dbPath: join(dir, "queue.db"),
      feed: mockGridFeed(() => new Date(now)),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(now),
      readiness: async () => ready(now),
      caller: "page",
      jobSecretNames: () => secrets,
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = async (query = "", c: ApiContext = ctx) => handleApi(c, "GET", "/api/view/jobs", new URLSearchParams(`tz=Europe/Paris${query}`));
  const view = async (query = "", c?: ApiContext) => (await get(query, c)).body as Record<string, any>;
  const rows = (body: Record<string, any>) => (body.groups as any[]).flatMap((g) => g.rows);
  const row = (body: Record<string, any>, id: string) => rows(body).find((r: any) => r.job_id === id);

  /** The `jobs` mockup's twelve jobs, one per state. */
  function seedDay(): void {
    // Needs you: failing, paused itself, a secret missing, held by the Claude limit.
    store.upsert(run("cal~1", "cal", { status: "failed", error: "command exited with code 1; stderr: calsync: reading config\ncalsync: token expired", completedAt: iso(paris("2026-12-05T05:12:00")) }));
    store.upsert(run("cal~2", "cal", { scheduledFor: undefined, notBefore: iso(paris("2026-12-07T05:00:00")), deadline: iso(paris("2026-12-07T07:00:00")) }));
    store.insertJob(
      jobRecord("cal", "Sync calendar", {
        cadence: { kind: "weekdays" },
        window: { start: "05:00", end: "07:00" },
        template: { runner: "command", command: SECRET_LINE, secrets: ["CAL_TOKEN"], cwd: "~" },
        pendingTaskId: "cal~2",
        lastTaskId: "cal~1",
        lastOutcome: "failed",
        consecutiveFailures: 2,
      }),
    );
    store.upsert(run("ip~1", "ip", { status: "failed", error: "Claude Code is not signed in on this Mac.", completedAt: iso(paris("2026-12-05T03:12:00")) }));
    store.insertJob(jobRecord("ip", "Inbox summary – personal", { status: "paused", pauseReason: "auto: Claude Code is not signed in on this Mac.", consecutiveFailures: 3, lastTaskId: "ip~1", lastOutcome: "failed" }));
    store.upsert(run("mail~1", "mail", { scheduledFor: iso(paris("2026-12-07T06:30:00")) }));
    store.insertJob(
      jobRecord("mail", "Mail triage", { template: { runner: "command", command: "~/bin/triage.sh --all", secrets: ["MAIL_PASSWORD"] }, pendingTaskId: "mail~1" }),
    );
    store.upsert(run("sw~2", "sw", { notBefore: iso(paris("2026-12-05T16:30:00")), scheduledFor: iso(paris("2026-12-05T16:31:00")), deadline: iso(paris("2026-12-06T08:00:00")) }));
    store.recordEvent("sw~2", { kind: "deferred", details: { retry_at: iso(paris("2026-12-05T16:30:00")), reason: "Claude limit" } });
    store.insertJob(jobRecord("sw", "Summarize inbox – work", { pendingTaskId: "sw~2" }));
    // Running.
    store.upsert(run("disk~9", "disk", { status: "running" }));
    store.insertJob(jobRecord("disk", "Disk check", { cadence: { kind: "hours", every: 6 }, window: undefined, template: { runner: "command", command: "df -h", secrets: [] }, pendingTaskId: "disk~9" }));
    // Planned: a retry, a late one, one that ends, a bound one, a plain one.
    store.upsert(run("tag~3", "tag", { status: "failed", error: "OpenAI: 429 rate limit", completedAt: iso(paris("2026-12-05T11:12:00")) }));
    store.upsert(run("tag~3r", "tag", { scheduledFor: iso(paris("2026-12-05T14:42:00")), deadline: iso(paris("2026-12-05T16:00:00")) }));
    store.insertJob(jobRecord("tag", "Tag new issues", { pendingTaskId: "tag~3r", lastTaskId: "tag~3", lastOutcome: "failed" }));
    store.upsert(run("news~4", "news", { scheduledFor: iso(paris("2026-12-05T04:00:00")), deadline: iso(paris("2026-12-05T16:00:00")) }));
    store.insertJob(jobRecord("news", "News scan", { pendingTaskId: "news~4" }));
    store.upsert(run("launch~2", "launch", { scheduledFor: iso(paris("2026-12-06T05:00:00")) }));
    store.insertJob(jobRecord("launch", "Launch watch", { window: undefined, until: "2026-12-14", runsLeft: 3, pendingTaskId: "launch~2" }));
    store.upsert(run("night~1", "night", { status: "completed", completedAt: iso(paris("2026-12-05T03:00:00")), result: { text: "All green." }, receipt: { estimatedCarbonGCo2: 0.1 } as never }));
    store.upsert(run("night~2", "night", { scheduledFor: iso(paris("2026-12-06T02:00:00")) }));
    store.insertJob(
      jobRecord("night", "Nightly report", {
        pendingTaskId: "night~2",
        lastTaskId: "night~1",
        lastOutcome: "ok",
        wake: { on: "failures", boundAt: iso(T0 - DAY) },
        originSessionId: "11111111-2222-4333-8444-555555555555",
      }),
    );
    store.upsert(run("wd~1", "wd", { status: "completed", completedAt: iso(paris("2026-12-03T04:00:00")), result: { text: "Five quiet wins this week, and one loud one." } }));
    store.upsert(run("wd~2", "wd", { scheduledFor: iso(paris("2026-12-07T03:00:00")) }));
    store.insertJob(jobRecord("wd", "Weekly digest", { cadence: { kind: "weekly", days: ["mon", "thu"] }, pendingTaskId: "wd~2", lastTaskId: "wd~1", lastOutcome: "ok" }));
    // Paused and ended.
    store.insertJob(jobRecord("bk", "Backup check", { status: "paused", pauseReason: "manual", pausedAt: iso(paris("2026-12-02T10:00:00")), window: undefined }));
    for (let i = 1; i <= 12; i++) store.upsert(run(`promo~${i}`, "promo", { status: "completed", completedAt: iso(paris("2026-11-30T01:00:00") - i * DAY) }));
    store.insertJob(jobRecord("promo", "Holiday promo copy", { status: "ended", endReason: "count", endedAt: iso(paris("2026-11-30T02:00:00")) }));
  }

  it("day: each state gives the design's group and line, the header counts, the sidebar and the Agenda agree", async () => {
    seedDay();
    const body = await view();
    expect(body.title).toBe("Jobs");
    expect(body.sub).toBe("12 jobs · 4 need you");
    expect(body.dense).toBe(false);
    expect(body.columns).toEqual(["Job", "Next run", "Last run"]);
    expect(body.groups.map((g: any) => [g.title, g.count])).toEqual([
      ["Needs you", 4],
      ["Running", 1],
      ["Planned", 5],
      ["Paused and ended", 2],
    ]);
    // What the page draws: the line's text, then its hint.
    const line = (id: string) => {
      const l = row(body, id).line;
      return l ? [l.text, l.hint].filter(Boolean).join(" ") : undefined;
    };
    // One shape for every line, the readiness problems' (`text`, `tone`, `hint`, `copy`).
    for (const r of rows(body)) if (r.line) expect(Object.keys(r.line).sort()).toEqual(["copy", "hint", "text", "tone"]);
    expect(line("cal")).toBe("2 runs in a row failed: “calsync: token expired”. One more failure pauses the job.");
    // A failing job's line is red, as the mockup draws it.
    expect(row(body, "cal").line.tone).toBe("danger");
    expect(row(body, "cal").about).toBe("Every weekday, 05:00–07:00 · Command");
    // One word list: the dense Repeats column says "Weekdays" where the sentence says "Every weekday".
    expect([row(body, "cal").schedule, row(body, "cal").schedule_short]).toEqual(["Every weekday, 05:00–07:00", "Weekdays, 05:00–07:00"]);
    expect([row(body, "wd").schedule, row(body, "wd").schedule_short]).toEqual(["Every Mon and Thu, 00:00–08:00", "Every Mon and Thu, 00:00–08:00"]);
    expect([row(body, "disk").schedule, row(body, "disk").schedule_short]).toEqual(["Every 6 hours", "Every 6 hours"]);
    expect(line("ip")).toBe("Paused itself after 3 failed runs in a row: Claude Code is not signed in on this Mac.");
    expect(row(body, "ip").action_states).toMatchObject({ resume: { allowed: true }, run_now: { allowed: false, reason: "Resume it first" } });
    expect(row(body, "mail").line).toEqual({ text: "MAIL_PASSWORD is not set, so its runs fail.", tone: "danger", hint: "Set it in a terminal:", copy: "tidegap jobs secrets set MAIL_PASSWORD" });
    expect(row(body, "mail").action_states.run_now).toEqual({ allowed: false, reason: "A secret is missing" });
    expect(line("sw")).toBe("Held by your Claude limit until 16:30, then runs before tomorrow 08:00.");
    expect(row(body, "sw").next.text).toBe("after 16:30");
    expect(row(body, "disk").next.text).toBe("running now");
    expect(row(body, "disk").about).toBe("Every 6 hours · Command");
    expect(row(body, "disk").action_states.run_now).toEqual({ allowed: false, reason: "A run is running now" });
    expect(line("tag")).toBe("Retry planned 14:42, before 16:00. The last run failed: “OpenAI: 429 rate limit”.");
    expect(row(body, "tag").next.text).toBe("retry 14:42");
    expect(line("news")).toBe(`Waiting to run: the ${process.platform === "darwin" ? "Mac" : "computer"} was off or asleep at 04:00. It runs at the next chance, before 16:00.`);
    expect(row(body, "news").next.text).toBe("next chance");
    expect(row(body, "launch")).toMatchObject({ badge: "3 runs left", about: "Every day · ends after 14 Dec", line: null });
    expect(row(body, "night").about).toBe("Every day, 00:00–08:00 · on a failure it wakes Claude Code session 11111111 (set from Claude Code)");
    expect(row(body, "night").last).toEqual({ text: "ok today 03:00 · 0.1 g", tone: null });
    expect(row(body, "wd").about).toBe("Every Mon and Thu, 00:00–08:00 · last said: “Five quiet wins this week, and one loud one”");
    expect(line("bk")).toBe("Paused by you on 2 Dec · Every day");
    expect(row(body, "bk").next.text).toBe("none while paused");
    expect(line("promo")).toBe("Ended 30 Nov: its runs are done. An ended job can only be removed; its 12 runs stay in the Journal.");
    expect(Object.keys(row(body, "promo").action_states)).toEqual(["remove"]);
    // An ended job has no "0 runs left" badge: its line says it ended.
    expect(row(body, "promo").badge).toBeNull();
    // The one-line row's time column (66 px, "Sun 03:00" at most): the server's short words for every state.
    expect(Object.fromEntries(rows(body).map((r: any) => [r.job_id, r.next.short]))).toEqual({
      cal: "Mon",
      ip: "paused",
      mail: "Mon 06:30",
      sw: "held",
      disk: "running",
      tag: "retry",
      news: "waiting",
      launch: "Sun 05:00",
      night: "Sun 02:00",
      wd: "Mon 03:00",
      bk: "paused",
      promo: "ended",
    });
    for (const r of rows(body)) expect(r.next.short.length).toBeLessThanOrEqual(9);
    // A list under 30 jobs draws every act: no one-act field.
    expect(rows(body).every((r: any) => r.act === null)).toBe(true);
    expect(row(body, "wd").run_now_toast).toEqual({ text: "“Weekly digest” runs once more within 5 minutes. Its planned run Mon 03:00 stays.", fix: null });
    // Fixed button places: Pause or Resume and Run now on every open job.
    for (const r of rows(body).filter((x: any) => x.group !== "ended")) {
      expect(Object.keys(r.action_states)).toEqual(expect.arrayContaining([r.state === "paused" || r.state === "paused_itself" ? "resume" : "pause", "run_now"]));
    }
    // Needs you in the order of the design's lines: failing, paused itself, a secret missing, the Claude limit.
    expect(body.groups[0].rows.map((r: any) => r.job_id)).toEqual(["cal", "ip", "mail", "sw"]);
    // Sorted by next run inside Planned.
    expect(body.groups[2].rows.map((r: any) => r.job_id)).toEqual(["news", "tag", "night", "launch", "wd"]);
    // One rule: the sidebar count and the Agenda's jobs line say the same number.
    const needs = (await handleApi(ctx, "GET", "/api/view/needs-you", new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;
    expect(needs.jobs_need_you).toBe(4);
    const agenda = (await handleApi(ctx, "GET", "/api/view/agenda", new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;
    // The Jobs header's count: ended jobs too.
    expect(agenda.jobs_line.text).toBe("Jobs: 12 · 4 need you (1 paused after 3 failures)");
    // Plain words, and never a command line in the list.
    for (const text of strings(body)) for (const word of BANNED) expect([text, word.test(text)]).toEqual([text, false]);
    expect(JSON.stringify(body)).not.toContain("s3cr3t");
    expect(JSON.stringify(body)).not.toContain("--all");
  });

  it("states=1 on /api/jobs adds the job's group and the menu's status line by the same rule", async () => {
    seedDay();
    const res = await handleApi({ ...ctx, scheduler: undefined }, "GET", "/api/jobs", new URLSearchParams("states=1&tz=Europe/Paris"));
    const jobs = (res.body as { jobs: Record<string, any>[] }).jobs;
    const of = (id: string) => jobs.find((j) => j.job_id === id)!;
    // Not planned yet: the line names the window's start (design "Jobs ▸"), never the deadline as an hour.
    expect([of("cal").group, of("cal").status_line]).toEqual(["needs_you", "2 runs failed · next Mon 05:00"]);
    expect([of("ip").group, of("ip").status_line]).toEqual(["needs_you", "paused after 3 failures"]);
    expect([of("night").group, of("night").status_line]).toEqual(["planned", "next Sun 02:00 · last ok 03:00"]);
    expect([of("disk").group, of("disk").status_line]).toEqual(["running", "running now"]);
    expect([of("bk").group, of("bk").status_line]).toEqual(["paused", "paused"]);
  });

  it("states=1 reads what the jobs need at once: per job only Remove's counts, none for a caller that may not remove", async () => {
    const db = (store as unknown as { db: { prepare(sql: string): unknown } }).db;
    const prepare = db.prepare.bind(db);
    let statements = 0;
    db.prepare = (sql: string) => {
      statements++;
      return prepare(sql);
    };
    const seed = (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        const id = `j${i}`;
        store.upsert(run(`${id}~1`, id, { status: "completed", completedAt: iso(T0 - DAY) }));
        store.upsert(run(`${id}~2`, id, { status: i % 3 === 0 ? "running" : "scheduled", scheduledFor: iso(T0 + HOUR) }));
        store.insertJob(jobRecord(id, `Job ${i}`, { pendingTaskId: `${id}~2`, lastTaskId: `${id}~1`, lastOutcome: "ok" }));
      }
    };
    /** The statements `states=1` adds to `/api/jobs`. */
    const added = async (c: ApiContext) => {
      const count = async (q: string) => {
        statements = 0;
        await handleApi({ ...c, scheduler: undefined }, "GET", "/api/jobs", new URLSearchParams(q));
        return statements;
      };
      return (await count("states=1&tz=Europe/Paris")) - (await count("tz=Europe/Paris"));
    };
    seed(0, 10);
    const author10 = await added(ctx);
    const reader10 = await added({ ...ctx, canAuthorJobs: false });
    seed(10, 30);
    const author30 = await added(ctx);
    const reader30 = await added({ ...ctx, canAuthorJobs: false });
    db.prepare = prepare;
    // 20 more jobs: Remove's two counts each (its waiting runs, its finished runs), nothing else per job.
    expect([author30 - author10, reader30 - reader10]).toEqual([40, 0]);
  });

  it("empty: the one sentence, New job and the templates; an extension-like caller gets no New job", async () => {
    const body = await view();
    expect(body.sub).toBe("No jobs yet");
    expect(body.groups).toEqual([]);
    expect(body.filter).toBeNull();
    expect(body.empty.title).toBe("No jobs yet.");
    expect(body.empty.templates.map((t: any) => t.line)).toEqual([
      "A prompt to Claude Code · weekdays, 00:00–08:00",
      "A command, then a short summary · every day, 00:00–06:00",
    ]);
    expect(body.empty.ask).toBe("Or ask your agent: “check my mail every weekday morning”.");
    // Each template says what it runs, for its icon.
    expect(body.empty.templates.map((t: any) => t.kind)).toEqual(["prompt", "command"]);
    const reader = await view("", { ...ctx, canAuthorJobs: false });
    expect([reader.new_job, reader.empty.new_job, reader.empty.templates]).toEqual([null, null, []]);
  });

  it("200 jobs: dense, state buttons with counts, only Needs you open, Planned paged by 50, rows built for the shown page only", async () => {
    for (let i = 0; i < 200; i++) {
      const id = `j${String(i).padStart(3, "0")}`;
      const paused = i % 20 === 0;
      store.upsert(run(`${id}~1`, id, { scheduledFor: iso(T0 + (i + 1) * MIN) }));
      store.insertJob(
        jobRecord(id, i % 2 === 0 ? `Inbox summary – work ${i}` : `Inbox summary – home ${i}`, {
          status: paused ? "paused" : "active",
          pauseReason: paused ? (i % 40 === 0 ? "auto: boom" : "manual") : undefined,
          pendingTaskId: paused ? undefined : `${id}~1`,
          template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "none", cwd: i % 2 === 0 ? "/home/u/work-inbox" : "/home/u/home-inbox" },
        }),
      );
    }
    reads.gets = 0;
    const body = await view("", ctx);
    expect(body.dense).toBe(true);
    expect(body.sub).toBe("200 jobs · 5 need you");
    expect(body.columns).toEqual(["Job", "Repeats", "Next run", "Last run"]);
    expect(body.states.map((s: any) => `${s.label} ${s.count}`)).toEqual(["All 200", "Needs you 5", "Running 0", "Planned 190", "Paused 5", "Ended 0"]);
    expect(body.sort_line).toBe("Sorted by next run");
    const planned = body.groups.find((g: any) => g.id === "planned");
    expect([planned.open, planned.rows.length, planned.expand]).toEqual([false, 0, { label: "Show 190", group: "planned" }]);
    expect(body.groups.find((g: any) => g.id === "needs_you").rows).toHaveLength(5);
    // A dense row draws one act (mockup `jobs-many`): Resume on a job that paused itself, Run now on a planned one.
    expect(new Set(body.groups.find((g: any) => g.id === "needs_you").rows.map((r: any) => r.act))).toEqual(new Set(["resume"]));
    // The live runs of 190 jobs once, then the last runs of the 5 shown rows: no read per hidden row.
    expect(reads.gets).toBeLessThanOrEqual(190 + 5);
    const page1 = (await get("&group=planned")).body as Record<string, any>;
    expect(page1.rows).toHaveLength(50);
    expect(page1.more).toMatchObject({ label: "Show 50 more" });
    expect(new Set(page1.rows.map((r: any) => r.act))).toEqual(new Set(["run_now"]));
    const ids = new Set<string>();
    const sizes: number[] = [];
    for (let c: string | null = ""; c !== null; ) {
      const p = (await get(`&group=planned&cursor=${c}`)).body as Record<string, any>;
      for (const r of p.rows) ids.add(r.job_id);
      sizes.push(p.rows.length);
      c = p.more?.cursor ?? null;
    }
    expect([ids.size, sizes]).toEqual([190, [50, 50, 50, 40]]);
    expect((await get("&group=planned&cursor=x")).status).toBe(400);
    expect((await get("&group=planned&cursor=50")).status).toBe(400);
    // A state button with no job: its list says so.
    expect(body.none_line).toBeNull();
    const running = await view("&state=running");
    expect([running.groups, running.none_line]).toEqual([[], "No job is running."]);
    expect((await view("&state=paused")).none_line).toBeNull();
    expect((await get("&group=nope")).status).toBe(400);
  });

  it("a tie on the next run is broken by the title's code points, then the id, in every locale", async () => {
    const at = iso(paris("2026-12-06T03:00:00"));
    for (const [id, title] of [["j3", "apple"], ["j1", "Banana"], ["j2", "Ápfel"], ["j5", "apple"], ["j4", "apple"]] as const) {
      store.upsert(run(`${id}~1`, id, { scheduledFor: at }));
      store.insertJob(jobRecord(id, title, { pendingTaskId: `${id}~1` }));
    }
    // "B" (U+0042) < "a" (U+0061) < "Á" (U+00C1); a locale order would put the three apples first.
    expect(rows(await view()).map((r: any) => r.job_id)).toEqual(["j1", "j3", "j4", "j5", "j2"]);
  });

  it("pages by the last row shown: a job that moves between two pages makes no other job skip a page", async () => {
    for (let i = 0; i < 120; i++) {
      const id = `j${String(i).padStart(3, "0")}`;
      store.upsert(run(`${id}~1`, id, { scheduledFor: iso(T0 + (i + 1) * MIN) }));
      store.insertJob(jobRecord(id, `Job ${i}`, { pendingTaskId: `${id}~1` }));
    }
    const first = (await get("&group=planned")).body as Record<string, any>;
    const shown = new Set<string>(first.rows.map((r: any) => r.job_id));
    expect(shown.size).toBe(50);
    // Between two pages the first job of page 1 is planned after every other: the order moves up by one.
    store.upsert(run("j000~1", "j000", { scheduledFor: iso(T0 + 10 * HOUR) }));
    const later = new Set<string>();
    for (let c: string | null = first.more.cursor; c !== null; ) {
      const p = (await get(`&group=planned&cursor=${c}`)).body as Record<string, any>;
      for (const r of p.rows) later.add(r.job_id);
      c = p.more?.cursor ?? null;
    }
    // Every job page 1 did not show comes on a later page (an offset of 50 skipped j050).
    for (let i = 50; i < 120; i++) expect(later.has(`j${String(i).padStart(3, "0")}`), `j${i}`).toBe(true);
  });

  it("a command job shows the script an interpreter runs, never the interpreter", async () => {
    const commands: Array<[string, string, string | undefined]> = [
      ["sh1", "bash ~/bin/sync.sh --all", undefined],
      ["py1", "/usr/bin/env python3 scripts/report.py", undefined],
      ["py2", "python3 -m tool.main", "/home/u/tools"],
      ["sh2", "bash -c 'curl x'", undefined],
      ["df1", "df -h", undefined],
    ];
    for (const [id, command, cwd] of commands) store.insertJob(jobRecord(id, id, { template: { runner: "command", command, secrets: [], ...(cwd ? { cwd } : {}) } }));
    const body = await view();
    expect(commands.map(([id]) => row(body, id).runs)).toEqual(["Command · sync.sh", "Command · report.py", "Command · tools", "Command", "Command · df"]);
  });

  it("the filter keeps look-alike names apart by what each runs and where", async () => {
    store.insertJob(jobRecord("a", "Inbox summary", { template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "none", cwd: "/home/u/work-inbox" } }));
    store.insertJob(jobRecord("b", "Inbox summary", { template: { runner: "prompt", prompt: "p", provider: "claude-code", tools: "none", cwd: "/home/u/home-inbox" } }));
    store.insertJob(jobRecord("c", "Labels", { template: { runner: "command", command: "~/bin/labels.sh", secrets: [] } }));
    const all = await view();
    expect(rows(all).map((r: any) => r.runs).sort()).toEqual(["Claude Code · home-inbox", "Claude Code · work-inbox", "Command · labels.sh"]);
    const work = await view("&q=work-inbox");
    expect(rows(work).map((r: any) => r.job_id)).toEqual(["a"]);
    expect(work.filter.line).toBe("1 matches");
    const none = await view("&q=larch");
    expect(none.filter.line).toBe("No job matches “larch”.");
    expect(rows(await view("&q=LABELS.SH")).map((r: any) => r.job_id)).toEqual(["c"]);
  });

  it("the sidebar count, the Jobs list, the Agenda's jobs line, the row and the pane count the same jobs and runs over generated ledgers", async () => {
    // A seeded generator: the same 40 ledgers on every run.
    let seed = 7;
    // mulberry32: every bit of the output is mixed, so small ranges are not correlated.
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const db = () => (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db;
    const seen = new Set<number>();
    const states = new Set<string>();
    const endedRuns = new Set<number>();
    for (let ledger = 0; ledger < 40; ledger++) {
      db().prepare("DELETE FROM jobs").run();
      db().prepare("DELETE FROM task_events").run();
      db().prepare("DELETE FROM tasks").run();
      secrets = rand(2) === 0 ? ["CAL_TOKEN"] : [];
      const n = 1 + rand(6);
      for (let i = 0; i < n; i++) {
        const id = `j${i}`;
        const status = (["active", "active", "active", "paused", "ended"] as const)[rand(5)];
        const pending = rand(3) === 0 ? undefined : `${id}~${rand(2) === 0 ? "2" : "2r"}`;
        if (pending) {
          const kind = rand(4);
          const at = T0 + (kind === 0 ? -2 * HOUR : kind === 1 ? 3 * HOUR : 20 * HOUR);
          // A run held by the Claude limit: its earliest start is the deferral's `retry_at`.
          const held = rand(3) === 0;
          store.upsert(run(pending, id, { status: rand(5) === 0 ? "running" : "scheduled", scheduledFor: iso(at), notBefore: held ? iso(at - MIN) : undefined }));
          if (held) store.recordEvent(pending, { kind: "deferred", details: { retry_at: iso(at - MIN) } });
        }
        store.insertJob(
          jobRecord(id, `Job ${i}`, {
            status,
            pauseReason: status === "paused" ? (rand(2) === 0 ? "manual" : "auto: boom") : undefined,
            ...(rand(3) === 0 ? { template: { runner: "command" as const, command: "x.sh", secrets: rand(2) === 0 ? ["CAL_TOKEN"] : [] } } : {}),
            consecutiveFailures: rand(3),
            lastOutcome: rand(2) === 0 ? "failed" : "ok",
            pendingTaskId: pending,
          }),
        );
        if (rand(8) === 0) db().prepare("UPDATE jobs SET template_json = '{bad' WHERE job_id = ?").run(id);
        // Finished runs: some failed and retried (once or twice), some cancelled.
        for (let k = 0, runs = rand(5); k < runs; k++) {
          const at = T0 - (k + 1) * DAY;
          const status = (["completed", "completed", "failed", "cancelled"] as const)[rand(4)];
          store.upsert(run(`${id}~${10 + k}`, id, { status, enqueuedAt: iso(at - HOUR), completedAt: iso(at) }));
          for (let r = 0, retries = status === "failed" ? rand(3) : 0; r < retries; r++) {
            store.upsert(run(`${id}~${10 + k}r${r === 0 ? "" : r + 1}`, id, { status: rand(2) === 0 ? "failed" : "completed", enqueuedAt: iso(at + r * MIN), completedAt: iso(at + (r + 1) * MIN) }));
          }
        }
      }
      const list = await view();
      const needsYou = (await handleApi(ctx, "GET", "/api/view/needs-you", new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;
      const agenda = (await handleApi(ctx, "GET", "/api/view/agenda", new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;
      const want = list.need_you as number;
      seen.add(want);
      for (const r of rows(list)) states.add(r.state);
      expect(needsYou.jobs_need_you, `ledger ${ledger}`).toBe(want);
      const line = agenda.jobs_line?.text as string | undefined;
      if (want > 0) expect(line, `ledger ${ledger}`).toContain(`· ${want} need${want === 1 ? "s" : ""} you`);
      else if (line) expect(line, `ledger ${ledger}`).not.toContain("need");
      // One count of jobs: the header's and the Agenda line's (its parts add up to it when nobody needs you).
      const total = Number(/^(\d+) jobs?\b/.exec(list.sub)![1]);
      const said = want > 0 ? Number(/^Jobs: (\d+) ·/.exec(line!)![1]) : [...line!.matchAll(/(\d+) (?:active|paused|ended)/g)].reduce((n, m) => n + Number(m[1]), 0);
      expect(said, `ledger ${ledger}`).toBe(total);
      // One count of a job's runs: the ended row's line, the pane's title and Remove's question.
      for (const r of rows(list).filter((x: any) => x.state === "ended")) {
        const pane = (await handleApi(ctx, "GET", `/api/view/job/${r.job_id}`, new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;
        const inRow = Number(/its (\d+) runs? stays? in the Journal/.exec(r.line.hint)?.[1] ?? 0);
        const inRemove = Number(/Its (\d+) finished runs? stays? in the Journal/.exec(r.action_states.remove.confirm.body)?.[1] ?? (/Its finished run stays/.test(r.action_states.remove.confirm.body) ? 1 : 0));
        expect([r.job_id, inRow, inRemove], `ledger ${ledger}`).toEqual([r.job_id, pane.runs.count, pane.runs.count]);
        endedRuns.add(pane.runs.count);
      }
    }
    // The generator reaches healthy ledgers and ledgers with several jobs that need you.
    expect(seen.has(0) && [...seen].some((n) => n >= 3)).toBe(true);
    // Ended jobs with no run, one run and several.
    expect([0, 1].every((n) => endedRuns.has(n)) && [...endedRuns].some((n) => n >= 2)).toBe(true);
    expect([...states].sort()).toEqual(["corrupt", "ended", "failing", "held_by_limit", "late", "paused", "paused_itself", "planned", "retry_planned", "running", "secret_missing"]);
  });

  const statusLines = async () => {
    const res = await handleApi({ ...ctx, scheduler: undefined }, "GET", "/api/jobs", new URLSearchParams("states=1&tz=Europe/Paris"));
    return new Map((res.body as { jobs: Record<string, any>[] }).jobs.map((j) => [j.job_id, j.status_line]));
  };

  it("a window not planned yet reads in the job's zone, its day too, with the zone's note", async () => {
    // 11:40 in Paris is 19:40 in Tokyo: the Tokyo job's next window opens tomorrow there, today in Paris.
    store.upsert(run("tk~2", "tk", { scheduledFor: undefined, notBefore: "2026-12-05T20:00:00.000Z", deadline: "2026-12-05T22:00:00.000Z" }));
    store.insertJob(jobRecord("tk", "Tokyo digest", { timeZone: "Asia/Tokyo", window: { start: "05:00", end: "07:00" }, pendingTaskId: "tk~2" }));
    const body = await view();
    expect(row(body, "tk").next.text).toMatch(/^tomorrow, 05:00–07:00 (JST|GMT\+9)$/);
    expect(row(body, "tk").next.sub).toBe("hour picked when the forecast covers it");
    expect((await statusLines()).get("tk")).toMatch(/^next tomorrow 05:00 (JST|GMT\+9)$/);
  });

  it("inside a window that crosses midnight the run is due now, until the window's end with its day", async () => {
    now = paris("2026-12-05T23:30:00");
    store.upsert(run("nt~2", "nt", { scheduledFor: undefined, notBefore: iso(paris("2026-12-05T22:00:00")), deadline: iso(paris("2026-12-06T06:00:00")) }));
    store.insertJob(jobRecord("nt", "Night sync", { window: { start: "22:00", end: "06:00" }, pendingTaskId: "nt~2" }));
    const body = await view();
    expect(row(body, "nt").state).toBe("planned");
    expect(row(body, "nt").next.text).toBe("now until tomorrow 06:00");
    expect((await statusLines()).get("nt")).toBe("now until tomorrow 06:00");
    now = paris("2026-12-06T01:00:00");
    expect(row(await view(), "nt").next.text).toBe("now until 06:00");
  });

  it("the zone note compares the offsets at the time the cell shows, across a change to summer time", async () => {
    // Paris and Lagos share +01:00 on 27 Mar 2027; from 28 Mar Paris is +02:00 and Lagos stays +01:00.
    now = Date.parse("2027-03-27T12:00:00+01:00");
    store.upsert(run("lg~2", "lg", { scheduledFor: undefined, notBefore: "2027-03-29T04:00:00.000Z", deadline: "2027-03-29T06:00:00.000Z" }));
    store.insertJob(jobRecord("lg", "Lagos report", { timeZone: "Africa/Lagos", window: { start: "05:00", end: "07:00" }, pendingTaskId: "lg~2" }));
    const body = await view();
    expect(row(body, "lg").next.text).toMatch(/^Mon, 05:00–07:00 (WAT|GMT\+1)$/);
    // The schedule is said at now, when the two zones agree.
    expect(row(body, "lg").schedule).toBe("Every day, 05:00–07:00");
  });

  it("a job in another zone names its zone after the window", async () => {
    store.insertJob(jobRecord("ny", "New York report", { timeZone: "America/New_York" }));
    store.insertJob(jobRecord("pa", "Paris report"));
    const body = await view();
    expect(row(body, "ny").about).toMatch(/^Every day, 00:00–08:00 (EST|GMT-5)$/);
    expect(row(body, "pa").about).toBe("Every day, 00:00–08:00");
  });

  it("the task pane's Run the job now is the Jobs list's run_now, one rule", async () => {
    seedDay();
    // A failed run of each job that has one: the failing job (a secret missing), the one that paused itself, the retried one.
    const list = await view();
    for (const [jobId, runId] of [["cal", "cal~1"], ["ip", "ip~1"], ["tag", "tag~3"]] as const) {
      const pane = (await handleApi(ctx, "GET", `/api/view/task/${encodeURIComponent(runId)}`, new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;
      const act = (pane.acts as any[]).find((a) => a.key === "run_job_now");
      expect([jobId, act?.state]).toEqual([jobId, row(list, jobId).action_states.run_now]);
    }
  });

  it("an end date is the same day for a caller in any zone", async () => {
    store.upsert(run("launch~2", "launch", { scheduledFor: iso(paris("2026-12-06T05:00:00")) }));
    store.insertJob(jobRecord("launch", "Launch watch", { window: undefined, until: "2026-12-14", pendingTaskId: "launch~2" }));
    for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Europe/Paris", "UTC"]) {
      const body = (await handleApi(ctx, "GET", "/api/view/jobs", new URLSearchParams(`tz=${tz}`))).body as Record<string, any>;
      expect([tz, row(body, "launch").about]).toEqual([tz, "Every day · ends after 14 Dec"]);
    }
  });

  it("after its deadline a waiting run is late in the Agenda's words, and a time on another day has its day", async () => {
    store.upsert(run("old~4", "old", { scheduledFor: iso(paris("2026-12-04T23:00:00")), deadline: iso(paris("2026-12-05T08:00:00")) }));
    store.insertJob(jobRecord("old", "Old scan", { pendingTaskId: "old~4" }));
    const body = await view();
    const mac = process.platform === "darwin" ? "Mac" : "computer";
    expect(row(body, "old").line).toMatchObject({ text: `Waiting to run: the ${mac} was off or asleep at yesterday 23:00.`, hint: "Late 12 h 40 min. It runs at the next chance." });
    const off = { ...ctx, readiness: async () => assessReadiness({ daemon: "not_installed", lastTickAt: null, runners: null, pendingByProvider: {}, now: new Date(now) }) };
    expect(row(await view("", off), "old").line).toMatchObject({ text: "Waiting to run: tasks cannot run now.", hint: "Late 12 h 40 min. It runs once they can." });
  });

  it("with the background service off a late run says tasks cannot run, and Run now's toast says so", async () => {
    store.upsert(run("news~4", "news", { scheduledFor: iso(paris("2026-12-05T04:00:00")), deadline: iso(paris("2026-12-05T16:00:00")) }));
    store.insertJob(jobRecord("news", "News scan", { pendingTaskId: "news~4" }));
    const off = { ...ctx, readiness: async () => assessReadiness({ daemon: "not_installed", lastTickAt: null, runners: null, pendingByProvider: {}, now: new Date(now) }) };
    const body = await view("", off);
    expect(row(body, "news").line).toMatchObject({ text: "Waiting to run: tasks cannot run now.", hint: "It runs once they can, before 16:00." });
    // A late run is due: Run now waits for it, so no toast.
    expect(row(body, "news").run_now_toast).toBeNull();
    store.upsert(run("wd~2", "wd", { scheduledFor: iso(paris("2026-12-07T03:00:00")) }));
    store.insertJob(jobRecord("wd", "Weekly digest", { pendingTaskId: "wd~2" }));
    const said = "“Weekly digest” will run once more, but tasks cannot run: the background service is off.";
    // A server that cannot start the service offers no fix; one that can offers the status's Start it, in its state.
    expect(row(await view("", off), "wd").run_now_toast).toEqual({ text: said, fix: null });
    const starter = (alive: boolean) => ({ ...off, dispatcher: { state: () => ({ ui_child: { alive } }) } as unknown as ApiContext["dispatcher"] });
    expect(row(await view("", starter(false)), "wd").run_now_toast).toEqual({ text: said, fix: { kind: "start", label: "Start it", state: { allowed: true } } });
    expect(row(await view("", starter(true)), "wd").run_now_toast.fix.state).toEqual({ allowed: false, reason: "Started from this page; it runs now." });
  });

  it("a window the forecast does not cover yet has no picked hour: core's placeholder time is not shown as one", async () => {
    // Core stores a new occurrence at its earliest start plus a minute, with no estimate, until the forecast covers it.
    store.upsert(run("cal~2", "cal", { notBefore: iso(paris("2026-12-07T05:00:00")), scheduledFor: iso(paris("2026-12-07T05:01:00")), deadline: iso(paris("2026-12-07T07:00:00")) }));
    store.insertJob(jobRecord("cal", "Sync calendar", { cadence: { kind: "weekdays" }, window: { start: "05:00", end: "07:00" }, pendingTaskId: "cal~2" }));
    // Once planned, the hour has an estimate: it is shown.
    store.upsert(run("wd~2", "wd", { notBefore: iso(paris("2026-12-07T00:00:00")), scheduledFor: iso(paris("2026-12-07T03:00:00")), estimatedCarbonGCo2: 0.2, deadline: iso(paris("2026-12-07T08:00:00")) }));
    store.insertJob(jobRecord("wd", "Weekly digest", { cadence: { kind: "weekly", days: ["mon", "thu"] }, pendingTaskId: "wd~2" }));
    const body = await view();
    expect(row(body, "cal").next).toMatchObject({ text: "Mon, 05:00–07:00", sub: "hour picked when the forecast covers it", band: null, short: "Mon" });
    expect(row(body, "wd").next).toMatchObject({ text: "Mon 03:00", sub: null, short: "Mon 03:00" });
    // Run now's toast names the run as the cell does.
    expect(row(body, "cal").run_now_toast.text).toBe("“Sync calendar” runs once more within 5 minutes. Its planned run Mon 05:00 stays.");
    const pane = (await handleApi(ctx, "GET", "/api/view/job/cal", new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;
    expect(pane.runs.live).toMatchObject({ text: "Mon", sub: "Mon, 05:00–07:00 · hour picked when the forecast covers it" });
  });

  it("after Run now the planned run stays the next run, as the toast says, and Run now waits for the extra run", async () => {
    store.upsert(run("wd~2", "wd", { scheduledFor: iso(paris("2026-12-07T03:00:00")) }));
    store.upsert(run("wd~2x", "wd", { scheduledFor: iso(now), expedited: true } as never));
    store.insertJob(jobRecord("wd", "Weekly digest", { cadence: { kind: "weekly", days: ["mon", "thu"] }, pendingTaskId: "wd~2", extraTaskId: "wd~2x" }));
    const body = await view();
    expect(row(body, "wd")).toMatchObject({ state: "planned", group: "planned", next: { text: "Mon 03:00", short: "Mon 03:00" } });
    expect(row(body, "wd").action_states.run_now).toEqual({ allowed: false, reason: "A run already starts at 11:40, within 5 minutes." });
    const pane = (await handleApi(ctx, "GET", "/api/view/job/wd", new URLSearchParams("tz=Europe/Paris"))).body as Record<string, any>;
    expect(pane.runs.live).toMatchObject({ task_id: "wd~2", label: "Planned", text: "Mon 03:00" });
    // Once the extra run runs, the job is running.
    store.upsert(run("wd~2x", "wd", { status: "running", scheduledFor: iso(now) }));
    const after = await view();
    expect(row(after, "wd")).toMatchObject({ state: "running", group: "running", next: { short: "running" } });
    expect(row(after, "wd").action_states.run_now).toEqual({ allowed: false, reason: "A run is running now" });
  });
});

describe("the view modules", () => {
  it("import one another without a circle", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "../src/ui/views");
    const graph = new Map<string, string[]>();
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(join(dir, file), "utf8");
      const deps = [...text.matchAll(/^(?:import|export)[^;]*?from "\.\/([a-z-]+)\.js";/gms)].map((m) => `${m[1]}.ts`);
      graph.set(file, deps);
    }
    expect(graph.get("job-rules.ts")).toEqual(["actions.ts", "words.ts"]);
    expect(graph.get("actions.ts")).toEqual(["words.ts"]);
    const circles: string[] = [];
    const walk = (file: string, path: string[]) => {
      for (const dep of graph.get(file) ?? []) {
        if (dep === path[0]) circles.push([...path, dep].join(" → "));
        else if (!path.includes(dep)) walk(dep, [...path, dep]);
      }
    };
    for (const file of graph.keys()) walk(file, [file]);
    expect(circles).toEqual([]);
  });
});
