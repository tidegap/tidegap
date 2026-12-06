/**
 * The server's word list, its formatters and the view router (redesign U3).
 * Times are fixed instants; the zone is the one the caller sends.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import { VIEW_NAMES } from "../src/ui/views/router.js";
import { bandOf, countText, durationText, Formatter, gramsText, serverZone, WORDS, WORDS_VERSION, zoneOf } from "../src/ui/views/words.js";

/** Words R29 keeps out of every label, line and toast. */
const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i];

/** Every string in a value, depth first. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

/** Sat 5 Dec 2026, 14:32 in Paris. */
const NOW = new Date("2026-12-05T13:32:00.000Z");
const paris = new Formatter("Europe/Paris", NOW);

describe("formatters", () => {
  it("give the design's strings for the design's examples", () => {
    expect(paris.dayTime("2026-12-06T02:00:00.000Z")).toBe("tomorrow 03:00");
    expect(paris.dayTime("2026-12-13T02:00:00.000Z")).toBe("Sun 13 Dec 03:00");
    expect(new Formatter("Europe/Paris", new Date("2026-12-03T10:00:00.000Z")).dayTime("2026-12-06T02:00:00.000Z")).toBe("Sun 03:00");
    expect(paris.dayTime("2026-12-05T14:00:00.000Z")).toBe("today 15:00");
    expect(durationText(95 * 60_000)).toBe("95 min");
    expect(countText(20_412)).toBe("20,412");
    expect(gramsText(2.14)).toBe("2.1 g");
    expect(gramsText(38.44)).toBe("38.4 g");
    expect(gramsText(0.4)).toBe("0.4 g");
    expect(gramsText(1204.4)).toBe("1,204 g");
    expect(paris.date("2026-12-05T13:32:00.000Z")).toBe("Sat 5 Dec");
    expect(paris.shortDate("2026-11-30T12:00:00.000Z")).toBe("30 Nov");
  });

  it("days: midnight and 23:59 belong to their own day, in the caller's zone", () => {
    // 23:59 and 00:00 in Paris.
    expect(paris.day("2026-12-05T22:59:00.000Z")).toBe("today");
    expect(paris.day("2026-12-05T23:00:00.000Z")).toBe("tomorrow");
    expect(paris.day("2026-12-04T22:59:00.000Z")).toBe("yesterday");
    expect(paris.day("2026-12-04T23:00:00.000Z")).toBe("today");
    // The same instant is already tomorrow in Tokyo.
    expect(new Formatter("Asia/Tokyo", NOW).dayTime("2026-12-05T15:30:00.000Z")).toBe("tomorrow 00:30");
    expect(paris.day("2027-01-04T12:00:00.000Z")).toBe("Mon 4 Jan 2027");
    expect(paris.time("2026-12-05T23:00:00.000Z")).toBe("00:00");
  });

  it("times across a change of summer time in Europe/Paris and America/New_York", () => {
    // Paris: 29 Mar 2026, 02:00 becomes 03:00.
    const p = new Formatter("Europe/Paris", new Date("2026-03-28T12:00:00.000Z"));
    expect(p.dayTime("2026-03-29T00:30:00.000Z")).toBe("tomorrow 01:30");
    expect(p.dayTime("2026-03-29T01:30:00.000Z")).toBe("tomorrow 03:30");
    // Paris: 25 Oct 2026, 03:00 becomes 02:00; the hour 02:xx comes twice.
    const q = new Formatter("Europe/Paris", new Date("2026-10-25T00:10:00.000Z"));
    expect([q.time("2026-10-25T00:30:00.000Z"), q.time("2026-10-25T01:30:00.000Z")]).toEqual(["02:30", "02:30"]);
    expect(q.day("2026-10-25T22:59:00.000Z")).toBe("today");
    expect(q.day("2026-10-25T23:00:00.000Z")).toBe("tomorrow");
    // New York: 8 Mar 2026, 02:00 becomes 03:00; 1 Nov 2026, 02:00 becomes 01:00.
    const ny = new Formatter("America/New_York", new Date("2026-03-07T17:00:00.000Z"));
    expect(ny.dayTime("2026-03-08T06:59:00.000Z")).toBe("tomorrow 01:59");
    expect(ny.dayTime("2026-03-08T07:00:00.000Z")).toBe("tomorrow 03:00");
    const nyFall = new Formatter("America/New_York", new Date("2026-11-01T04:00:00.000Z"));
    expect([nyFall.time("2026-11-01T05:30:00.000Z"), nyFall.time("2026-11-01T06:30:00.000Z")]).toEqual(["01:30", "01:30"]);
    expect(nyFall.day("2026-11-02T04:59:00.000Z")).toBe("today");
    expect(nyFall.day("2026-11-02T05:00:00.000Z")).toBe("tomorrow");
  });

  it("ages and durations", () => {
    expect(paris.ago(NOW.getTime() - 30_000)).toBe("just now");
    expect(paris.ago(NOW.getTime() - 2 * 60_000)).toBe("2 min ago");
    expect(paris.ago(NOW.getTime() - 3 * 3_600_000)).toBe("3 h ago");
    expect(paris.ago(NOW.getTime() - 2 * 86_400_000)).toBe("2 days ago");
    expect(paris.ago(NOW.getTime() + 60_000)).toBe("just now");
    expect(durationText(20_000)).toBe("under 1 min");
    expect(durationText(185 * 60_000)).toBe("3 h 5 min");
    expect(durationText(180 * 60_000)).toBe("3 h");
    expect(durationText(3 * 86_400_000)).toBe("3 days");
  });

  it("ages and durations spelled out, as the readiness dialog writes them", () => {
    expect(paris.ago(NOW.getTime() - 30_000, true)).toBe("just now");
    expect(paris.ago(NOW.getTime() - 60_000, true)).toBe("1 minute ago");
    expect(paris.ago(NOW.getTime() - 42 * 60_000, true)).toBe("42 minutes ago");
    expect(paris.ago(NOW.getTime() - 3_600_000, true)).toBe("1 hour ago");
    expect(paris.ago(NOW.getTime() - 3 * 3_600_000, true)).toBe("3 hours ago");
    expect(paris.ago(NOW.getTime() - 2 * 86_400_000, true)).toBe("2 days ago");
    expect(durationText(20_000, true)).toBe("under a minute");
    expect(durationText(60_000, true)).toBe("1 minute");
    expect(durationText(95 * 60_000, true)).toBe("95 minutes");
    expect(durationText(181 * 60_000, true)).toBe("3 hours 1 minute");
    expect(durationText(180 * 60_000, true)).toBe("3 hours");
    expect(durationText(3 * 86_400_000, true)).toBe("3 days");
  });

  it("bands come from the grid feed's thresholds", () => {
    expect([bandOf(31), bandOf(99.9), bandOf(100), bandOf(449), bandOf(700)]).toEqual([
      { band: "very_clean", word: "very clean" },
      { band: "very_clean", word: "very clean" },
      { band: "clean", word: "clean" },
      { band: "average", word: "average" },
      { band: "very_dirty", word: "very dirty" },
    ]);
  });

  it("an invalid or missing zone falls back to the server's", () => {
    expect(zoneOf("Europe/Paris")).toBe("Europe/Paris");
    for (const bad of [null, undefined, "", "Mars/Olympus", "x".repeat(100), "../../etc"]) expect(zoneOf(bad)).toBe(serverZone());
  });
});

describe("the word list", () => {
  it("holds no word R29 bans, and every entry is a non-empty string", () => {
    // A shortcut line's words between two key caps may be a space alone.
    const { lines, ...shortcuts } = WORDS.shortcuts;
    for (const s of strings({ ...WORDS, shortcuts })) expect(s.trim().length, s).toBeGreaterThan(0);
    for (const s of strings(lines)) expect(s.length, s).toBeGreaterThan(0);
    for (const s of strings(WORDS)) for (const word of BANNED) expect([s, word.test(s)]).toEqual([s, false]);
  });

  it("shortcut lines as key caps and words: the dialog's text, with each key as its own part", () => {
    const flat = (line: ({ key: string } | { text: string })[]) => line.map((p) => ("key" in p ? `[${p.key}]` : p.text)).join("");
    const { moveAround, selectedTask } = WORDS.shortcuts.lines;
    expect(moveAround.map(flat)).toEqual([
      "[j] [k] next, previous row; the pane follows",
      "[↵] open in the pane · [Esc] close",
      "[1]–[4] Agenda, Journal, Jobs, Timeline",
      "[/] search · [f] filter this list",
      "[.] open the row's menu",
      "[?] this list",
    ]);
    expect(selectedTask.map(flat)).toEqual([
      "[n] Run now",
      "[m] Move… (Later or a time)",
      "[c] Cancel · [⇧C] Stop series…",
      "[u] mark read or unread",
      "[⌫] dismiss a failure",
      "[R] reply · [⌘↵] send the reply",
      "[⌘Z] undo the last Cancel or Move",
    ]);
    // The old flat words stay for the frame that reads them, and agree with the parts.
    expect(flat(selectedTask[2]!)).toBe(`[c] ${WORDS.shortcuts.cancel.replace("⇧C", "[⇧C]")}`);
    expect(flat(moveAround[0]!)).toBe(`[j] [k] ${WORDS.shortcuts.rows}`);
    expect(flat(selectedTask[4]!)).toBe(`[⌫] ${WORDS.shortcuts.dismiss}`);
  });

  it("a load failure has one sentence per view, and the line under it", () => {
    expect(WORDS.loading.failed).toEqual({
      agenda: "Could not load the Agenda.",
      journal: "Could not load finished tasks.",
      jobs: "Could not load the jobs.",
      timeline: "Could not load the Timeline.",
      settings: "Could not load Settings.",
      task: "Could not load this task.",
      job: "Could not load this job.",
    });
    expect([WORDS.loading.answeredError, WORDS.loading.noAnswer]).toEqual(["Tidegap answered with an error. Nothing changed.", "Tidegap did not answer. Nothing changed."]);
  });

  it("the new-events pill: one, many with the number's slot up to the most, more past it", () => {
    const e = WORDS.events;
    expect(e).toEqual({ show: "Show", one: "1 new event", many: "{n} new events", max: 99, more: "99+ new events" });
    // What a page does: pick by the server's most, put the number in; no word of its own.
    const pill = (n: number) => (n === 1 ? e.one : n > e.max ? e.more : e.many.replace("{n}", String(n)));
    expect([1, 3, 99, 100, 5_000].map(pill)).toEqual(["1 new event", "3 new events", "99 new events", "99+ new events", "99+ new events"]);
  });

  it("its version follows its content", () => {
    expect(WORDS_VERSION).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("GET /api/view/*", () => {
  let dir: string;
  let store: TaskStore;
  let ctx: ApiContext;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-words-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    ctx = { store, dbPath: ":memory:", feed: mockGridFeed(() => NOW), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown", now: () => NOW };
  });
  afterAll(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("words: the list and its version; a title of 120 characters passes through the needs-you view unchanged", async () => {
    const res = await handleApi(ctx, "GET", "/api/view/words", new URLSearchParams());
    expect(res).toEqual({ status: 200, body: { version: WORDS_VERSION, words: WORDS, as_of: new Formatter(serverZone(), NOW).time(NOW.getTime()) } });
    const title = "T".repeat(120);
    store.upsert({ taskId: "f1", status: "failed", enqueuedAt: "2026-12-05T10:00:00.000Z", completedAt: "2026-12-05T11:00:00.000Z", region: "FR", title, error: "boom", bodyJson: "{}" });
    const view = await handleApi(ctx, "GET", "/api/view/needs-you", new URLSearchParams("tz=Europe/Paris"));
    expect((view.body as { failed_groups: Array<{ title: string }> }).failed_groups[0]!.title).toBe(title);
    expect((view.body as { tz: string }).tz).toBe("Europe/Paris");
  });

  it("unknown view 404, wrong method 405, an extension caller 403 on every view but words", async () => {
    expect((await handleApi(ctx, "GET", "/api/view/nope", new URLSearchParams())).status).toBe(404);
    expect((await handleApi(ctx, "GET", "/api/view", new URLSearchParams())).status).toBe(404);
    expect((await handleApi(ctx, "GET", "/api/view/words/x", new URLSearchParams())).status).toBe(404);
    expect((await handleApi(ctx, "POST", "/api/view/words", new URLSearchParams())).status).toBe(405);
    const ext: ApiContext = { ...ctx, canReply: false, caller: "extension" };
    for (const name of VIEW_NAMES) {
      expect([name, (await handleApi(ext, "GET", `/api/view/${name}`, new URLSearchParams())).status]).toEqual([name, name === "words" ? 200 : 403]);
    }
  });

  it("every view answer ends with its time in the caller's zone; an error answer has none", async () => {
    for (const name of VIEW_NAMES) {
      const body = (await handleApi(ctx, "GET", `/api/view/${name}`, new URLSearchParams("tz=America/New_York"))).body as Record<string, unknown>;
      expect([name, Object.keys(body).at(-1), body.as_of]).toEqual([name, "as_of", "08:32"]);
    }
    expect((await handleApi(ctx, "GET", "/api/view/nope", new URLSearchParams())).body).toEqual({ error: "not found" });
  });

  it("as_of across midnight and both DST changes, in the caller's zone (fixed instants, no wall clock)", async () => {
    const cases: [string, string, string][] = [
      ["2026-12-05T22:59:00.000Z", "Europe/Paris", "23:59"],
      ["2026-12-05T23:00:00.000Z", "Europe/Paris", "00:00"],
      ["2026-03-29T00:59:00.000Z", "Europe/Paris", "01:59"],
      ["2026-03-29T01:00:00.000Z", "Europe/Paris", "03:00"],
      ["2026-10-25T00:30:00.000Z", "Europe/Paris", "02:30"],
      ["2026-10-25T01:30:00.000Z", "Europe/Paris", "02:30"],
      ["2026-11-01T05:30:00.000Z", "America/New_York", "01:30"],
      ["2026-11-01T06:30:00.000Z", "America/New_York", "01:30"],
    ];
    for (const [at, tz, want] of cases) {
      const body = (await handleApi({ ...ctx, now: () => new Date(at) }, "GET", "/api/view/words", new URLSearchParams(`tz=${tz}`))).body as Record<string, unknown>;
      expect([at, tz, body.as_of]).toEqual([at, tz, want]);
    }
  });
});

describe("view scope through the server", () => {
  const TOKEN = "view-words-page-token-0123456789";
  let dir: string;
  let ui: UiServer;
  let ext: string;
  let mac: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-scope-"));
    const assetDir = join(dir, "ui");
    mkdirSync(assetDir);
    writeFileSync(join(assetDir, "index.html"), "<!doctype html><title>tidegap</title>");
    const registry = new ClientRegistry(dir);
    ext = registry.add({ name: "Chrome", kind: "extension" }).token;
    mac = registry.add({ name: "Mac", kind: "macos" }).token;
    ui = await startUiServer({ token: TOKEN, port: 0, dbPath: join(dir, "queue.db"), stateDir: dir, assetDir, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown" });
  });
  afterAll(async () => {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const status = async (path: string, token: string, origin?: string) =>
    (await fetch(`${ui.url}${path}`, { headers: { authorization: `Bearer ${token}`, ...(origin ? { origin } : {}) } })).status;

  it("the page and the Mac app get every view; an extension token gets words, 403 on the others, 404 on an unknown one", async () => {
    const origin = "chrome-extension://abcdefghijklmnop";
    for (const name of VIEW_NAMES) {
      expect([name, await status(`api/view/${name}`, TOKEN)]).toEqual([name, 200]);
      expect([name, await status(`api/view/${name}`, mac)]).toEqual([name, 200]);
      expect([name, await status(`api/view/${name}`, ext, origin)]).toEqual([name, name === "words" ? 200 : 403]);
      // A Mac token pasted into an extension is an extension caller.
      expect([name, await status(`api/view/${name}`, mac, origin)]).toEqual([name, name === "words" ? 200 : 403]);
    }
    expect(await status("api/view/nope", ext, origin)).toBe(404);
    expect(await status("api/view/words", "nope")).toBe(401);
  });
});
