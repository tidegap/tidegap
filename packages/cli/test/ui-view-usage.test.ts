/**
 * `GET /api/view/usage`: the sidebar's Claude limit control and its panel,
 * worded on the server from usage/v1 fixtures. Time is injected.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { guardedCommand } from "../src/commands/statusline-setup.js";
import { handleApi, type ApiContext } from "../src/ui/api.js";
import type { UsageDocument } from "../src/usage/index.js";
import { compactCount } from "../src/ui/views/usage.js";

const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i];
const MIN = 60_000;
/** Sat 5 Dec 2026, 14:32 in Paris. */
const T0 = Date.parse("2026-12-05T13:32:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** A usage/v1 document with a fresh statusline reading: 5 hours 72 % until 16:30, the week 40 % until Tue 14:28. */
function doc(claude: Partial<UsageDocument["claude"]> = {}, extra: Partial<UsageDocument> = {}): UsageDocument {
  return {
    schema: "usage/v1",
    generated_at: iso(T0),
    claude: {
      status: "ok",
      source: "statusline",
      fetched_at: iso(T0 - 6 * MIN),
      age_s: 360,
      stale: false,
      five_hour: { pct: 72, resets_at: "2026-12-05T15:30:00.000Z" },
      seven_day: { pct: 40, resets_at: "2026-12-08T13:28:00.000Z" },
      scoped: [{ model: "Opus", pct: 18, resets_at: "2026-12-08T13:28:00.000Z" }],
      ...claude,
    },
    line: "",
    ...extra,
  };
}

describe("the usage view", () => {
  let dir: string;
  let store: TaskStore;
  let usage: UsageDocument | Error;
  let asked: { spend: boolean; summary: boolean }[];
  let ctx: ApiContext;
  let settingsPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-usage-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    settingsPath = join(dir, "settings.json");
    usage = doc();
    asked = [];
    ctx = {
      store,
      dbPath: ":memory:",
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(T0),
      usage: async (opts) => {
        asked.push(opts);
        if (usage instanceof Error) throw usage;
        return usage;
      },
      statusline: { settingsPath, launcher: ["/usr/local/bin/node", "/opt/tidegap/dist/index.js"] },
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const view = async (query = "") => (await handleApi(ctx, "GET", "/api/view/usage", new URLSearchParams(`tz=Europe/Paris${query}`))).body as Record<string, any>;

  it("a fresh reading: Claude 5h · 72%, Resets 16:30; the panel's windows, source and note", async () => {
    const v = await view();
    expect(v.control).toEqual({ state: "ok", title: "Claude 5h · 72%", short: "Claude 72%", line: "Resets 16:30", action: null, pct: 72, tone: "ok" });
    expect(v.panel.title).toBe("Claude limits");
    expect(v.panel.note).toBe("Tidegap only reads these. “After the Claude limit resets” in Move uses the reset time.");
    expect(v.panel.claude).toEqual({
      sub: "from Claude Code · 14:26, 6 min ago",
      message: null,
      windows: [
        { label: "5 hours", pct: 72, text: "72%", resets: "resets 16:30", tone: "ok" },
        { label: "Week", pct: 40, text: "40%", resets: "resets Tue 14:28", tone: "ok" },
        { label: "Week, Opus", pct: 18, text: "18%", resets: "resets Tue 14:28", tone: "ok" },
      ],
    });
    expect(v.panel.show_spend).toEqual({ label: "Show spend", hint: "Reads your local Claude Code logs; takes a few seconds.", scanning: "Scanning…" });
    expect(v.panel.spend).toBeNull();
    expect(v.panel.setup).toBeNull();
    expect(asked).toEqual([{ spend: false, summary: false }]);
  });

  it("the tone turns amber at 85 % and red at 95 %, never green; the fullest window leads", async () => {
    usage = doc({ five_hour: { pct: 91, resets_at: "2026-12-05T15:30:00.000Z" } });
    expect((await view()).control).toMatchObject({ title: "Claude 5h · 91%", tone: "amber" });
    usage = doc({ five_hour: { pct: 30, resets_at: "2026-12-05T15:30:00.000Z" }, seven_day: { pct: 96, resets_at: "2026-12-08T13:28:00.000Z" } });
    expect((await view()).control).toMatchObject({ title: "Claude week · 96%", short: "Claude 96%", line: "Resets Tue 14:28", tone: "red" });
    usage = doc({ five_hour: { pct: 84.6, resets_at: "2026-12-05T15:30:00.000Z" } });
    expect((await view()).control.tone).toBe("ok");
  });

  it("an old reading says old and when it was read", async () => {
    usage = doc({ stale: true, fetched_at: iso(T0 - 52 * MIN), source: "statusline" });
    const v = await view();
    expect(v.control).toEqual({ state: "old", title: "Claude 5h · 72% · old", short: "Claude 72% · old", line: "Reading from 13:40, 52 min ago", action: null, pct: 72, tone: "old" });
    expect(v.panel.claude.message).toBe("Last good value; it may be old.");
  });

  it("no reading yet: Set up; with setup=1 the panel says what Connect Claude Code does", async () => {
    usage = doc({ status: "unavailable", error: { cause: "no_data", message: "no reading" }, five_hour: undefined, seven_day: undefined, scoped: [], source: undefined, fetched_at: undefined });
    const v = await view();
    expect(v.control).toEqual({ state: "setup", title: "Claude limits", short: "Claude", line: "No reading yet", action: "Set up", pct: null, tone: "none" });
    expect(v.panel.claude.message).toBeNull();
    expect(v.panel.setup).toBeNull();
    const open = await view("&setup=1");
    expect(open.panel.setup).toEqual({
      state: "absent",
      text: "Claude Code does not send its limits to Tidegap yet.",
      hint: "Connect Claude Code adds one line to Claude Code's settings so it shares its limits after each answer. Nothing else changes, and you can remove it.",
      action: "Connect Claude Code",
      after: "Connected before and the reading stopped? The same place shows Reconnect.",
      command: "/usr/local/bin/node /opt/tidegap/dist/index.js usage install-hook",
      connected: "Connected. Limits appear after Claude Code's next reply.",
      failed: "Could not connect Claude Code. Run this command instead:",
    });
  });

  it("setup for the user's own status line, an unreadable settings file, and a fresh reading (none)", async () => {
    usage = doc({ status: "unavailable", error: { cause: "no_data", message: "no reading" }, five_hour: undefined, seven_day: undefined, scoped: [] });
    writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: "command", command: "my-line" } }));
    expect((await view("&setup=1")).panel.setup).toMatchObject({ state: "other", text: "Claude Code does not send its limits to Tidegap yet. Your status line keeps working: Tidegap wraps it.", action: "Connect Claude Code" });
    writeFileSync(settingsPath, "{ not json");
    expect((await view("&setup=1")).panel.setup).toMatchObject({
      state: "unreadable",
      text: "Tidegap cannot read ~/.claude/settings.json, so it cannot connect: is not valid JSON.",
      hint: "Fix the file, then run this command:",
      action: null,
    });
    usage = doc();
    expect((await view("&setup=1")).panel.setup).toBeNull();
  });

  it("a hook from an older version or an old install: Reconnect, with what is wrong", async () => {
    usage = doc({ status: "unavailable", error: { cause: "no_data", message: "no reading" }, five_hour: undefined, seven_day: undefined, scoped: [] });
    const launcher = ctx.statusline!.launcher;
    writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: "command", command: `${launcher.join(" ")} usage hook -- sh -c 'echo me'` } }));
    expect((await view("&setup=1")).panel.setup).toMatchObject({ state: "legacy", text: "The Tidegap hook is from an older version.", action: "Reconnect" });
    // The launcher's paths do not exist here: the hook points at an install that is gone.
    writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: "command", command: guardedCommand(launcher) } }));
    expect((await view("&setup=1")).panel.setup).toMatchObject({ state: "stale", text: "The Tidegap hook points at an old install.", action: "Reconnect" });
  });

  it("could not read them: Claude limits ?, the reason in the panel; a failed read is never a 5xx", async () => {
    usage = doc({ status: "unavailable", error: { cause: "keychain_unavailable", message: "The Keychain did not answer." }, five_hour: undefined, seven_day: undefined, scoped: [] });
    const v = await view();
    expect(v.control).toEqual({ state: "unknown", title: "Claude limits ?", short: "Claude ?", line: "Could not read them", action: null, pct: null, tone: "none" });
    expect(v.panel.claude.message).toBe("The Keychain did not answer.");
    usage = new Error("EACCES /private/secret/path");
    const failed = await handleApi(ctx, "GET", "/api/view/usage", new URLSearchParams());
    expect(failed.status).toBe(200);
    expect(JSON.stringify(failed.body)).not.toContain("/private");
    expect((failed.body as Record<string, any>).control).toMatchObject({ title: "Claude limits ?", short: "Claude ?" });
  });

  it("limit reads off: no control; every window reset: says so", async () => {
    usage = doc({ status: "disabled", five_hour: undefined, seven_day: undefined, scoped: [] });
    const off = await view();
    expect(off.control).toBeNull();
    expect(off.panel.claude.message).toBe("Limit reads are off (TIDEGAP_USAGE=off).");
    usage = doc({ five_hour: { pct: 72, resets_at: iso(T0 - MIN) }, seven_day: { pct: 40, resets_at: iso(T0 - MIN) }, scoped: [] });
    const reset = await view();
    expect(reset.control).toMatchObject({ state: "reset", title: "Claude limits", short: "Claude", line: "Reset since the last reading" });
    expect(reset.panel.claude.windows[0]).toEqual({ label: "5 hours", pct: null, text: "reset since seen", resets: "", tone: "none" });
  });

  it("Codex: its plan, when it was seen, its windows; no limit reading; every window reset", async () => {
    usage = doc({}, { codex: { status: "ok", as_of: iso(T0 - 20 * MIN), plan_type: "plus", five_hour: { pct: 33, resets_at: "2026-12-05T16:28:00.000Z" }, seven_day: { pct: 43, resets_at: "2026-12-09T13:28:00.000Z" } } });
    expect((await view()).panel.codex).toEqual({
      title: "Codex",
      sub: "Plus · seen 20 min ago",
      message: null,
      windows: [
        { label: "5 hours", pct: 33, text: "33%", resets: "resets 17:28", tone: "ok" },
        { label: "Week", pct: 43, text: "43%", resets: "resets Wed 14:28", tone: "ok" },
      ],
    });
    usage = doc({}, { codex: { status: "no_limits" } });
    expect((await view()).panel.codex).toEqual({ title: "Codex", sub: null, windows: [], message: "No limit reading in the Codex logs yet." });
    usage = doc({}, { codex: { status: "ok", as_of: iso(T0 - 3 * 60 * MIN), plan_type: "plus", five_hour: { pct: null, resets_at: iso(T0 - MIN), state: "reset_since_seen" } } });
    expect((await view()).panel.codex).toEqual({ title: "Codex", sub: "Plus", windows: [], message: "No reading for 3 h." });
    usage = doc({}, { codex: { status: "not_found" } });
    expect((await view()).panel.codex).toBeNull();
  });

  it("spend on request: the table with its columns, groups and note", async () => {
    usage = doc(
      {},
      {
        claude_spend: {
          window: { start: "2026-12-05T11:30:00.000Z", basis: "five_hour", label: "current 5 h window" },
          total: { input: 1200, output: 3400, cache_write: 50_000, cache_read: 999_500, cost_usd: 1234.5 },
          by_model: [{ model: "claude-sonnet-5", input: 1200, output: 3400, cache_write: 50_000, cache_read: 999_500, cost_usd: 1.23 }],
          sessions: [{ session_id: "11111111-2222-4333-8444-555555555555", project: "repo", last_activity: "2026-12-05T13:20:00.000Z", input: 1, output: 2, cache_write: 3, cache_read: 4, cost_usd: null }],
          unpriced_models: ["mystery"],
          files_scanned: 3,
          note: "API list-price estimate, not billed",
        } as never,
      },
    );
    const v = await view("&spend=1");
    expect(asked).toEqual([{ spend: true, summary: false }]);
    expect(v.panel.spend).toMatchObject({
      title: "Claude spend",
      sub: "since 12:30 (current 5 h window)",
      note: "API list-price estimate, not billed. No price for mystery.",
    });
    expect(v.panel.spend.header.map((h: { text: string }) => h.text)).toEqual(["in", "out", "cache w", "cache r", "cost"]);
    expect(v.panel.spend.groups.map((g: { title: string | null }) => g.title)).toEqual([null, "By model", "Recent sessions"]);
    expect(v.panel.spend.groups[0].rows[0]).toEqual({
      label: "Total",
      counts: [
        { text: "1.2k", title: "1,200" },
        { text: "3.4k", title: "3,400" },
        { text: "50k", title: "50,000" },
        { text: "1.0M", title: "999,500" },
      ],
      cost: "$1,235",
    });
    expect(v.panel.spend.groups[2].rows[0]).toMatchObject({ label: "14:20 · repo", cost: "no price" });
  });

  it("compact counts", () => {
    expect([0, 999, 1000, 9_949, 27_000, 5_500_000, 999_500, 1e9].map(compactCount)).toEqual(["0", "999", "1.0k", "9.9k", "27k", "5.5M", "1.0M", "1.0B"]);
  });

  it("a server without a usage source draws nothing", async () => {
    delete ctx.usage;
    expect(await view()).toEqual({ tz: "Europe/Paris", control: null, panel: null, as_of: "14:32" });
  });

  it("no word R29 bans in any state", async () => {
    const states: UsageDocument[] = [
      doc(),
      doc({ stale: true, error: { cause: "network", message: "Could not reach the usage API." } }),
      doc({ status: "unavailable", error: { cause: "no_data", message: "x" }, five_hour: undefined, seven_day: undefined, scoped: [] }),
      doc({ status: "disabled", five_hour: undefined, seven_day: undefined, scoped: [] }),
    ];
    for (const d of states) {
      usage = d;
      const text = JSON.stringify(await view("&setup=1"));
      for (const word of BANNED) expect([word, word.test(text)]).toEqual([word, false]);
    }
  });
});
