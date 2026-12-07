/**
 * The Journal view (redesign U32): `GET /api/view/journal` answers every
 * finished task by day with its counts, search, filters, paging by cursor
 * and jump, ready to draw. Time is injected: the shot clock's Sat 5 Dec
 * 2026 11:40 in Paris.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, DEFAULT_JOB_CAPS, mockGridFeed, TaskStore, type JobRecord, type Readiness, type TaskRecord } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { forms, inZone, ODD_TIMES, ZONES } from "../../core-ts/test/fixtures/time-forms.js";
import { handleApi, type ApiContext } from "../src/ui/api.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i, /\bnull\b/, /\bundefined\b/, /NaN/];
/** Sat 5 Dec 2026, 11:40 in Paris: the shot clock. */
const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();
const paris = (local: string) => Date.parse(`${local}+01:00`);

function ready(now: number): Readiness {
  return assessReadiness({ daemon: "loaded", lastTickAt: iso(now - MIN), runners: null, pendingByProvider: {}, now: new Date(now) });
}

function done(id: string, at: number | string | undefined, extra: Partial<TaskRecord<unknown>> = {}): TaskRecord<unknown> {
  return {
    taskId: id,
    status: "completed",
    enqueuedAt: iso(T0 - 30 * DAY),
    region: "FR",
    title: `Task ${id}`,
    ...(at === undefined ? {} : { completedAt: typeof at === "number" ? iso(at) : at }),
    bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "claude-sonnet-4-6", prompt: `p ${id}` }),
    result: { text: `Result of ${id}.\nSecond line.` },
    readAt: iso(T0),
    ...extra,
  };
}

function job(id: string, title: string): JobRecord {
  return {
    jobId: id,
    title,
    status: "active",
    cadence: { kind: "daily" },
    window: { start: "05:00", end: "07:00" },
    timeZone: "Europe/Paris",
    template: { runner: "prompt", prompt: "Summarize the inbox.", provider: "anthropic", tools: "none" },
    caps: { ...DEFAULT_JOB_CAPS },
    notify: "every_run",
    createdAt: iso(T0 - 30 * DAY),
    updatedAt: iso(T0 - 30 * DAY),
    revision: 1,
    nextSeq: 1,
    consecutiveFailures: 0,
    retryUsed: 0,
  } as JobRecord;
}

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => (k === "cursor" || k === "task_id" || k === "ids" || k === "group" || k === "id" || k === "value" || k === "from" || k === "to" || k === "day" || k === "band" || k === "job_id" ? undefined : strings(x, out)));
  return out;
}

describe("GET /api/view/journal", () => {
  let dir: string;
  let store: TaskStore;
  let now: number;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-journal-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    now = T0;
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
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The store keeps a read marker only through markRead: a row with `readAt` is marked read after it is written. */
  const put = (r: TaskRecord<unknown>) => {
    store.upsert(r);
    if (r.readAt && (r.status === "completed" || r.status === "failed")) store.markRead(r.taskId, r.readAt);
  };
  const get = async (query = "") => handleApi(ctx, "GET", "/api/view/journal", new URLSearchParams(`tz=Europe/Paris${query ? `&${query}` : ""}`));
  const view = async (query = "") => {
    const res = await get(query);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as Record<string, any>;
  };
  const ids = (body: Record<string, any>) => (body.groups as any[]).flatMap((g) => g.items.map((i: any) => i.task_id));

  it("nothing finished yet: what lands here, and the waiting tasks of the Agenda", async () => {
    for (const id of ["a", "b", "c"]) store.upsert({ taskId: id, status: "scheduled", enqueuedAt: iso(T0), region: "FR", scheduledFor: iso(T0 + HOUR) });
    const body = await view();
    expect(body.sub).toBe("Nothing finished yet");
    expect(body.empty).toEqual({
      title: "Nothing finished yet.",
      body: "Each task lands here when it ends, with its result, its errors and its carbon receipt. New results also show at the top of the Agenda.",
      action: { key: "agenda", label: "3 tasks wait in the Agenda" },
    });
    expect([body.groups, body.filters, body.acts, body.end, body.no_match]).toEqual([[], [], [], null, null]);
  });

  it("a day: groups by day with exact counts, each outcome in its words, the header and Mark all read", async () => {
    put(done("today-1", paris("2026-12-05T10:12:00"), { readAt: undefined, receipt: { intensityGCo2PerKwh: 34, actualCarbonGCo2: 0.42, gridSource: "entsoe" } as any }));
    put(done("today-2", paris("2026-12-05T09:40:00"), { readAt: undefined, receipt: { intensityGCo2PerKwh: 34, actualCarbonGCo2: 0.5, gridSource: "mock" } as any }));
    put(done("today-3", paris("2026-12-05T07:36:00"), { status: "failed", result: undefined, error: "429 Too Many Requests", bodyJson: JSON.stringify({ type: "provider_call", provider: "openai", model: "m", prompt: "p" }) }));
    put(done("today-4", paris("2026-12-05T02:10:00"), { status: "cancelled", result: undefined }));
    put(done("yest-1", paris("2026-12-04T23:10:00"), { jobId: "j1" }));
    put(done("old-1", paris("2026-12-01T05:04:00")));
    const body = await view();
    expect(body.title).toBe("Journal");
    expect(body.sub).toBe("6 finished · 2 new");
    expect(body.groups.map((g: any) => [g.id, g.title, g.sub, g.count])).toEqual([
      ["day:2026-12-05", "Today", "Sat 5 Dec · 4", 4],
      ["day:2026-12-04", "Yesterday", "Fri 4 Dec · 1", 1],
      ["day:2026-12-01", "Tue 1 Dec", "1", 1],
    ]);
    const [a, b, c, d] = body.groups[0].items;
    expect(a).toMatchObject({ state: "Completed", time: "10:12", title: "Task today-1", line: "Result of today-1.", band: { band: "very_clean", word: "very clean" }, meta: "0.4 g", unread: true });
    expect(b.meta).toBe("0.5 g · sample data");
    expect(c).toMatchObject({ state: "Failed", time: "07:36", tags: [{ kind: "failed", text: "Failed" }], meta: "OpenAI", band: null });
    expect(c.line).toMatch(/^OpenAI /);
    expect(d).toMatchObject({ state: "Cancelled", tags: [{ kind: "cancelled", text: "Cancelled" }], meta: "nothing ran", line: null });
    expect(body.groups[1].items[0].tags).toEqual([{ kind: "job_run", text: "Job run" }]);
    expect(body.acts).toEqual([{ key: "bulk", label: "Mark all read", state: { allowed: true }, bulk: { act: "read", group: "results", ids: ["today-1", "today-2"] } }]);
    expect(body.end).toEqual({ line: "That is all 6 finished tasks.", more: null, jump: null });
    expect(body.filters.map((f: any) => f.label)).toEqual(["Status: All", "Job: Any", "Date: Any", "Runner: Any", "New only"]);
    expect(body.search).toEqual({ query: "", placeholder: "Search titles, prompts, jobs and results", clear: "Clear the search", line: null });
    expect(body.clear).toBeNull();
    for (const s of strings(body)) for (const re of BANNED) expect(re.test(s), s).toBe(false);

    // Nothing new: Mark all read stays, grey, with its reason.
    store.markReadMany(["today-1", "today-2"], "completed", iso(T0));
    const read = await view();
    expect(read.sub).toBe("6 finished");
    expect(read.acts[0]).toMatchObject({ label: "Mark all read", state: { allowed: false, reason: "No new results." } });
  });

  it("AE4: a search matches titles, prompts and jobs first, then results; words marked; the total and what was searched", async () => {
    store.insertJob(job("inbox", "Inbox summary – work"));
    for (let i = 0; i < 40; i++) put(done(`n${i}`, T0 - (i + 1) * HOUR));
    put(done("jobrun", paris("2026-12-01T05:04:00"), { jobId: "inbox", title: "Morning mail" }));
    put(done("titled", paris("2026-11-30T04:58:00"), { title: "Inbox Summary – home" }));
    put(done("prompted", paris("2026-11-29T04:00:00"), { title: "Plain", bodyJson: JSON.stringify({ type: "provider_call", provider: "anthropic", model: "m", prompt: "write the inbox summary" }) }));
    put(done("resulted", paris("2026-11-28T21:10:00"), { title: "Weekly review", result: { text: "Long start of a weekly review that runs on and on and on, and the inbox summary job missed Friday because the Mac was asleep." } }));
    const body = await view("q=inbox%20summary");
    expect(body.sub).toBe("4 matches in 44 finished tasks");
    expect(body.matches).toBe(4);
    expect(ids(body)).toEqual(["jobrun", "titled", "prompted", "resulted"]);
    expect(body.groups.map((g: any) => g.title)).toEqual(["Tue 1 Dec", "Mon 30 Nov", "Sun 29 Nov", "Sat 28 Nov"]);
    const titled = body.groups[1].items[0];
    expect(titled.marks.title).toEqual([[0, 13]]);
    const resulted = body.groups[3].items[0];
    expect(resulted.line).toBe("…of a weekly review that runs on and on and on, and the inbox summary job missed Friday because the Mac was asleep.");
    expect(resulted.marks.line).toEqual([[56, 69]]);
    expect(body.end).toEqual({ line: "That is all 4 matches. Search covered all 44 finished tasks.", more: null, jump: null });
    expect(body.search.line).toBe("“inbox summary” as written, in titles, prompts and job names, then in results and errors. Upper and lower case match for A to Z.");
    expect(body.clear).toEqual({ label: "Clear filters" });

    // Paging across the two passes: the first page holds the first pass, the next the result-only match.
    const p1 = await view("q=inbox%20summary&limit=3");
    expect(ids(p1)).toEqual(["jobrun", "titled", "prompted"]);
    expect(p1.end.line).toBe("Showing the newest 3 of 4 matches.");
    expect(p1.end.more.label).toBe("Load 1 older");
    expect(p1.end.jump).toBeNull();
    const p2 = await view(`q=inbox%20summary&limit=3&cursor=${p1.end.more.cursor}`);
    expect(ids(p2)).toEqual(["resulted"]);
    expect(p2.groups[0].sub).toBe("1");
    expect(p2.end.line).toBe("That is all 4 matches. Search covered all 44 finished tasks.");
  });

  it("`%`, `_` and quotes in a search are words, not patterns; no match repeats what was searched", async () => {
    put(done("pct", T0 - HOUR, { title: "50% off_sale" }));
    put(done("quote", T0 - 2 * HOUR, { title: 'say "hi" now' }));
    put(done("other", T0 - 3 * HOUR, { title: "500 offXsale" }));
    expect(ids(await view("q=%25"))).toEqual(["pct"]);
    expect(ids(await view("q=off_sale"))).toEqual(["pct"]);
    expect(ids(await view(`q=${encodeURIComponent('"hi"')}`))).toEqual(["quote"]);
    const none = await view("q=invoice%20larch&status=failed");
    expect(none.sub).toBe("0 matches in 3");
    expect(none.groups).toEqual([]);
    expect(none.end).toBeNull();
    expect(none.bound).toBeNull();
    expect(none.no_match).toEqual({
      title: "No task matches these filters.",
      body: "Nothing failed with “invoice larch” in its title, prompt, job or result. Search covers all finished tasks.",
      action: { key: "clear", label: "Clear filters" },
    });
    expect(none.filters[0].label).toBe("Status: Failed");
  });

  it("filters combine: status, job, runner, date and new only, each with its label", async () => {
    store.insertJob(job("inbox", "Inbox summary – work"));
    put(done("hit", T0 - HOUR, { jobId: "inbox", readAt: undefined }));
    put(done("read", T0 - 2 * HOUR, { jobId: "inbox" }));
    put(done("old", T0 - 10 * DAY, { jobId: "inbox", readAt: undefined }));
    put(done("failed", T0 - HOUR, { jobId: "inbox", status: "failed", error: "boom" }));
    put(done("openai", T0 - HOUR, { jobId: "inbox", readAt: undefined, bodyJson: JSON.stringify({ type: "provider_call", provider: "openai", model: "m", prompt: "p" }) }));
    const body = await view("status=completed&job=inbox&runner=anthropic&date=7d&new=1");
    expect(ids(body)).toEqual(["hit"]);
    expect(body.sub).toBe("1 match in 5 finished tasks");
    expect(body.filters.map((f: any) => f.label)).toEqual(["Status: Completed", "Job: Inbox summary – work", "Date: Last 7 days", "Runner: Anthropic", "New only"]);
    expect(body.filters.map((f: any) => f.on)).toEqual([true, true, true, true, true]);
    expect(body.filters[2].between).toEqual({ label: "Or between", from: "2026-11-29", to: "2026-12-05", from_label: "Sun 29 Nov", to_label: "Sat 5 Dec", from_name: "From", to_name: "To" });
    expect(body.filters[2].heading).toBe("Date");
    // A preset's pickers hold its own days: yesterday is one day.
    expect((await view("date=yesterday")).filters[2].between).toMatchObject({ from: "2026-12-04", to: "2026-12-04", from_label: "Fri 4 Dec" });
    // Mark all read marks the whole Journal's new results: it is not offered under a filter.
    expect(body.acts).toEqual([]);
    expect(body.end.line).toBe("That is the only match.");
    expect(ids(await view("from=2026-11-24&to=2026-11-26"))).toEqual(["old"]);
    expect((await view("from=2026-11-24&to=2026-11-26")).filters[2].label).toBe("Date: 24 Nov to 26 Nov");
    // Same finish time: the task id breaks the tie, as the ledger pages.
    expect(ids(await view("date=today"))).toEqual(["openai", "hit", "failed", "read"]);
  });

  it("the newest 1,000 of 1,050, Load older, a cursor stable under new writes, exact day counts across pages", async () => {
    // 1,050 tasks, 60 a day, newest first from 11:00 today.
    for (let i = 0; i < 1050; i++) put(done(`t${String(i).padStart(4, "0")}`, T0 - 40 * MIN - (i % 60) * 10 * MIN - Math.floor(i / 60) * DAY));
    const p1 = await view();
    expect(p1.sub).toBe("1,050 finished");
    expect(ids(p1)).toHaveLength(1000);
    expect(p1.end).toMatchObject({ line: "Showing the newest 1,000 of 1,050 finished tasks.", more: { label: "Load 50 older" }, jump: { label: "Jump to a date…" } });
    // The last day on the page goes on into the next: its count is the whole day's.
    const last = p1.groups[p1.groups.length - 1];
    expect(last.count).toBe(60);
    expect(last.items.length).toBeLessThan(60);
    // A task finishing now does not move the next page.
    put(done("fresh", T0));
    const p2 = await view(`cursor=${p1.end.more.cursor}`);
    expect(ids(p2)).toHaveLength(50);
    expect(new Set([...ids(p1), ...ids(p2)]).size).toBe(1050);
    expect(p2.groups[0].count).toBe(60);
    expect(p2.end).toEqual({ line: "That is all 1,051 finished tasks.", more: null, jump: null });
    // The page keeps 3,000 rows drawn at most: the server says how many, and the words of the line and of the way back.
    expect(p1.bound).toEqual({ rows: 3000, line: "Newer tasks left the list: it keeps 3,000 rows at most.", newest: { label: "Back to newest" } });
    expect(p2.bound).toEqual(p1.bound);
  });

  it("jump to a date: the page starts at that day's end; a day without tasks says so", async () => {
    put(done("d5", paris("2026-12-05T08:00:00")));
    put(done("d3", paris("2026-12-03T08:00:00")));
    put(done("d1", paris("2026-12-01T08:00:00")));
    const at3 = await view("jump=2026-12-03");
    expect(ids(at3)).toEqual(["d3", "d1"]);
    expect(at3.jump).toEqual({ day: "2026-12-03", date: "Thu 3 Dec", line: null });
    const at2 = await view("jump=2026-12-02");
    expect(ids(at2)).toEqual(["d1"]);
    expect(at2.jump.line).toBe("No task finished on Wed 2 Dec. The list starts with the tasks before it.");
    const before = await view("jump=2026-11-02");
    expect(ids(before)).toEqual([]);
    expect(before.jump.line).toBe("No task finished on or before Mon 2 Nov.");
    expect(before.no_match).toBeNull();
    const paged = await view("jump=2026-12-05&limit=1");
    expect(paged.end.line).toBe("Showing 1 from Sat 5 Dec back, of 3 finished tasks.");
  });

  it("a finish time in another stored form sits where Date.parse puts it; none sits last under Date unknown", async () => {
    put(done("canon-new", paris("2026-12-05T10:00:00")));
    put(done("offset", "2026-12-05T09:30:00+01:00"));
    put(done("canon-old", paris("2026-12-05T09:00:00")));
    put(done("none", undefined, { status: "cancelled", result: undefined }));
    const body = await view();
    expect(ids(body)).toEqual(["canon-new", "offset", "canon-old", "none"]);
    expect(body.groups.map((g: any) => [g.title, g.count])).toEqual([
      ["Today", 3],
      ["Date unknown", 1],
    ]);
    expect(body.sub).toBe("4 finished");
    // Paging one row at a time crosses both forms without a gap.
    const seen: string[] = [];
    let cursor = "";
    for (let i = 0; i < 6; i++) {
      const page = await view(`limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...ids(page));
      if (!page.end?.more) break;
      cursor = page.end.more.cursor;
    }
    expect(seen).toEqual(["canon-new", "offset", "canon-old", "none"]);
    expect(ids(await view("date=today"))).toEqual(["canon-new", "offset", "canon-old"]);
  });

  /** Every page of `query`, from the top, following `end.more`; `between` runs before each next page, given the page just read. */
  const walk = async (query: string, between: (page: number, body: Record<string, any>) => void = () => undefined) => {
    const pages: Record<string, any>[] = [];
    let cursor = "";
    for (let i = 0; i < 500; i++) {
      const page = await view(`${query}${cursor ? `&cursor=${cursor}` : ""}`);
      pages.push(page);
      if (!page.end?.more) break;
      cursor = page.end.more.cursor;
      between(i, page);
    }
    return pages;
  };
  /** The order the Journal promises: the finish time as Date.parse reads it, newest first (none last), then the task id, descending. */
  const expected = (rows: { id: string; at: string | null }[]) =>
    rows
      .map((r) => ({ id: r.id, k: Number.isFinite(Date.parse(r.at ?? "")) ? Date.parse(r.at!) : -Infinity }))
      .sort((a, b) => b.k - a.k || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .map((r) => r.id);

  it("walking every page returns each finished task once, in order, for every stored time form, ties and zone, while tasks finish between pages", async () => {
    // Ties: three rows per stored value; every form of times around the shot clock, and the odd values.
    const values = [...[-3 * DAY, -DAY - 1, -HOUR, -1, 0].flatMap((d) => forms(T0 - 2 * HOUR + d)), ...ODD_TIMES];
    const rows: { id: string; at: string | null }[] = [];
    let n = 0;
    for (const at of values) {
      for (let k = 0; k < 3; k++) {
        const id = `w${String(n++).padStart(4, "0")}`;
        rows.push({ id, at });
        put(done(id, at ?? undefined, { status: (["completed", "failed", "cancelled"] as const)[n % 3]! }));
      }
    }
    let walkedFresh = 0;
    for (const zone of ZONES) {
      await inZone(zone, async () => {
        // The zone holds for the whole walk: every page reads a time without an offset in the same zone.
        expect(process.env.TZ).toBe(zone);
        for (const limit of [7, 1000]) {
          let fresh = 0;
          const at = new Map(rows.map((r) => [r.id, r.at]));
          // A task finishing now (T0) lands in the walk only when it sorts after the cursor: above it, a page already
          // passed its place. Rows newer than now exist in a zone that reads a time without an offset as a later instant.
          const below: { id: string; at: string }[] = [];
          const pages = await walk(`limit=${limit}`, (_i, page) => {
            const id = `zz-${zone}-${limit}-${fresh++}`;
            const last = ids(page).at(-1)!;
            const k = Date.parse(at.get(last) ?? "");
            if (Number.isFinite(k) && (T0 < k || (T0 === k && id < last))) below.push({ id, at: iso(T0) });
            at.set(id, iso(T0));
            put(done(id, T0));
          });
          walkedFresh += below.length;
          expect(process.env.TZ).toBe(zone);
          const seen = pages.flatMap(ids);
          expect(seen, `${zone} ${limit}`).toEqual(expected([...rows, ...below]));
          expect(pages.every((p) => ids(p).length <= limit)).toBe(true);
          // Each day group counts the day's rows in all, wherever the page cuts it: the ledger's rows of that day, and on
          // page i also the i tasks that finished today (Sat 5 Dec in Paris) before it was read, shown in the walk or not.
          const perDay = new Map<string, number>();
          for (const p of pages) for (const g of p.groups) perDay.set(g.id, (perDay.get(g.id) ?? 0) + g.items.length);
          pages.forEach((p, i) => {
            for (const g of p.groups) expect(g.count, `${zone} ${limit} page ${i} ${g.id}`).toBe(perDay.get(g.id)! + (g.id === "day:2026-12-05" ? i - below.length : 0));
          });
          for (let i = 0; i < fresh; i++) store.upsert({ ...done(`zz-${zone}-${limit}-${i}`, T0), status: "cancelled" });
          // Clean the finished-now rows for the next walk.
          for (let i = 0; i < fresh; i++) store.upsert({ ...done(`zz-${zone}-${limit}-${i}`, T0), status: "queued", completedAt: undefined } as TaskRecord<unknown>);
        }
      });
    }
    // Not vacuous: in a zone behind UTC a task finishing now sorted after the cursor and was walked.
    expect(walkedFresh).toBeGreaterThan(0);
  });

  it("a search pages one stream: each day once, its count the day's matches; a filter's total is the sum of its rows", async () => {
    // Per day: 3 matches in the title and 3 only in the result, interleaved in time.
    for (let d = 0; d < 4; d++) {
      for (let i = 0; i < 6; i++) {
        const at = paris(`2026-12-0${5 - d}T0${i + 1}:00:00`);
        put(done(`d${d}-${i}`, at, i % 2 === 0 ? { title: `inbox note ${i}` } : { title: `Other ${i}`, result: { text: `Mentions the inbox in passing ${i}.` } }));
      }
      put(done(`d${d}-miss`, paris(`2026-12-0${5 - d}T09:00:00`)));
    }
    for (const limit of [4, 5, 1000]) {
      const pages = await walk(`q=inbox&limit=${limit}`);
      const seen = pages.flatMap(ids);
      expect(seen).toHaveLength(24);
      expect(new Set(seen).size).toBe(24);
      for (const p of pages) {
        const days = p.groups.map((g: any) => g.id);
        expect(new Set(days).size, `limit ${limit}`).toBe(days.length);
        for (const g of p.groups) expect(g.count).toBe(6);
      }
      // Days run newest first across pages: a day never comes back on a later page.
      const order = pages.flatMap((p) => p.groups.map((g: any) => g.id));
      expect([...new Set(order)]).toEqual(["day:2026-12-05", "day:2026-12-04", "day:2026-12-03", "day:2026-12-02"]);
      expect(order.filter((id, i) => i > 0 && id !== order[i - 1] && order.slice(0, i).includes(id))).toEqual([]);
      expect(pages[0]!.matches).toBe(24);
    }
    // A filter's total is the sum of its rows: under each filter, walk it all.
    for (const query of ["status=completed", "status=failed", "q=inbox&date=7d", "from=2026-12-03&to=2026-12-04", "new=1", "runner=anthropic"]) {
      const pages = await walk(`${query}&limit=5`);
      expect(pages.flatMap(ids).length, query).toBe(pages[0]!.matches);
    }
  });

  it("Cancelled by you when this page cancelled it, else Cancelled; one read of the page's cancelled rows", async () => {
    put(done("by-page", T0 - HOUR, { status: "cancelled", result: undefined }));
    store.recordEvent("by-page", { kind: "cancelled", actor: "page", details: {} });
    put(done("by-agent", T0 - 2 * HOUR, { status: "cancelled", result: undefined }));
    store.recordEvent("by-agent", { kind: "cancelled", actor: "agent:laptop", details: {} });
    put(done("by-cli", T0 - 3 * HOUR, { status: "cancelled", result: undefined }));
    store.recordEvent("by-cli", { kind: "cancelled", actor: "system", details: {} });
    put(done("unknown", T0 - 4 * HOUR, { status: "cancelled", result: undefined }));
    const body = await view();
    const tag = (id: string) => body.groups.flatMap((g: any) => g.items).find((i: any) => i.task_id === id).tags[0].text;
    expect(["by-page", "by-agent", "by-cli", "unknown"].map(tag)).toEqual(["Cancelled by you", "Cancelled", "Cancelled", "Cancelled"]);
    expect(body.groups[0].items.find((i: any) => i.task_id === "by-page").meta).toBe("nothing ran");
  });

  it("Mark all read says what it marks: the newest 200 of 230, then the rest; marking twice changes nothing", async () => {
    for (let i = 0; i < 230; i++) put(done(`u${String(i).padStart(3, "0")}`, T0 - (i + 1) * MIN, { readAt: undefined }));
    const before = await view();
    expect(before.sub).toBe("230 finished · 230 new");
    const act = before.acts[0];
    expect(act.label).toBe("Mark the newest 200 read");
    expect(act.bulk.ids).toEqual(Array.from({ length: 200 }, (_, i) => `u${String(i).padStart(3, "0")}`));
    const post = (ids: string[]) => handleApi(ctx, "POST", "/api/view/bulk", new URLSearchParams(), { act: "read", group: "results", version: store.ledgerChangeCount(), ids });
    expect((await post(act.bulk.ids)).body).toMatchObject({ done: 200 });
    const after = await view();
    expect(after.sub).toBe("230 finished · 30 new");
    expect(after.acts[0]).toMatchObject({ label: "Mark all read", bulk: { ids: expect.arrayContaining(["u229"]) } });
    expect(after.acts[0].bulk.ids).toHaveLength(30);
    expect((await post(act.bulk.ids)).body).toMatchObject({ done: 0 });
    expect((await view()).sub).toBe("230 finished · 30 new");
  });

  it("the task pane's place in the Journal: its day, its filters, the rows before and after it", async () => {
    put(done("today-1", paris("2026-12-05T10:12:00")));
    put(done("today-2", paris("2026-12-05T09:40:00")));
    put(done("today-3", paris("2026-12-05T07:36:00"), { status: "failed", result: undefined, error: "429 Too Many Requests" }));
    put(done("today-4", paris("2026-12-05T02:10:00")));
    put(done("yest-1", paris("2026-12-04T23:10:00")));
    put(done("old-1", paris("2026-12-01T05:04:00")));
    put(done("odd-1", "2026-12-01 06:00:00Z"));
    const place = async (id: string, query = "") => {
      const res = await handleApi(ctx, "GET", `/api/view/task/${id}`, new URLSearchParams(`tz=Europe/Paris&group=journal${query ? `&${query}` : ""}`));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return (res.body as Record<string, any>).head.position;
    };
    expect(await place("today-2")).toEqual({ text: "2 of 4 today", previous: "today-1", next: "today-3" });
    expect(await place("today-1")).toEqual({ text: "1 of 4 today", previous: null, next: "today-2" });
    expect(await place("yest-1")).toEqual({ text: "1 of 1 yesterday", previous: null, next: null });
    // A row in another stored time form counts in its day, in the Journal's order.
    expect(await place("old-1")).toEqual({ text: "2 of 2 on Tue 1 Dec", previous: "odd-1", next: null });
    // The filters the Journal shows narrow the place; a page cursor or a jump does not move it.
    expect(await place("today-4", "status=completed&cursor=xyz&jump=2026-12-01")).toEqual({ text: "3 of 3 today", previous: "today-2", next: null });
    expect(await place("today-3", "q=429")).toEqual({ text: "1 of 1 today", previous: null, next: null });
    // Not in the list it was opened from: no place.
    expect(await place("today-3", "status=completed")).toBeNull();
    expect(await place("today-1", "date=yesterday")).toBeNull();
  });

  it("refuses what it cannot read, and an extension token", async () => {
    for (const q of ["status=running", "runner=nobody", "date=week", "from=2026-02-30", "from=2026-12-05&to=2026-12-01", "limit=0", "limit=1001", "cursor=xyz", "jump=yesterday", "date=7d&from=2026-12-01"]) {
      expect((await get(q)).status, q).toBe(400);
    }
    ctx.caller = "extension";
    expect((await get()).status).toBe(403);
  });
});
