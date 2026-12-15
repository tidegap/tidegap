/**
 * `GET /api/view/settings` and `POST /api/view/limits` (redesign U39): the
 * Settings navigation, Grid region and Run limits worded on the server, on
 * a config file in a temporary folder. Time is injected.
 */

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { Appearance } from "../src/ui/appearance.js";
import { ClientRegistry } from "../src/ui/clients.js";
import type { RegionViewInputs } from "../src/region.js";
import { limitText, rankCatalog } from "../src/ui/views/settings.js";
import { regionCatalog } from "../src/region.js";

const BANNED = [/\btick/i, /dispatcher/i, /daemon/i, /ledger/i, /\bmcp\b/i, /quota reset/i, /enqueued/i, /task id/i];
/** Sat 5 Dec 2026, 14:32 in Paris. */
const T0 = Date.parse("2026-12-05T13:32:00.000Z");
const ENTSOE_SECRET = "entsoe-secret-0f9e8d7c6b5a";
const EM_SECRET = "em-secret-9a8b7c6d5e4f";

describe("the settings view", () => {
  let dir: string;
  let store: TaskStore;
  let configPath: string;
  let region: RegionViewInputs;
  let ctx: ApiContext;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-settings-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    configPath = join(dir, "config");
    region = { configPath, timeZone: "Europe/Paris", credentials: { entsoeSecurityToken: ENTSOE_SECRET, electricityMapsApiKey: EM_SECRET } };
    ctx = {
      store,
      dbPath: ":memory:",
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(T0),
      region,
      caller: "page",
      appearance: new Appearance({ configPath }),
      clients: new ClientRegistry(dir),
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = async (query = "") => handleApi(ctx, "GET", "/api/view/settings", new URLSearchParams(`tz=Europe/Paris${query}`));
  const view = async (query = "") => {
    const out = await get(query);
    expect(out.status).toBe(200);
    const text = JSON.stringify(out.body);
    for (const secret of [ENTSOE_SECRET, EM_SECRET]) expect(text).not.toContain(secret);
    for (const re of BANNED) expect(text).not.toMatch(re);
    return out.body as Record<string, any>;
  };
  const save = async (body: Record<string, unknown>) => {
    const out = await handleApi(ctx, "POST", "/api/view/limits", new URLSearchParams("tz=Europe/Paris"), body);
    // Every answer, refusals included, is scanned for the seeded keys.
    const text = JSON.stringify(out.body);
    for (const secret of [ENTSOE_SECRET, EM_SECRET]) expect(text).not.toContain(secret);
    return out;
  };

  it("answers the page and the Mac window, never an extension token", async () => {
    expect((await get()).status).toBe(200);
    ctx.caller = "macos";
    expect((await get()).status).toBe(200);
    ctx.caller = "extension";
    const refused = await get();
    // No read-only Settings: the 403 carries the sentence the page shows instead.
    expect(refused).toMatchObject({ status: 403, body: { error: "forbidden", code: "forbidden", line: "Settings open on the page that tidegap ui opens and in the Mac app." } });
    expect((await save({ setting: "retries", runners: [], value: "2" })).status).toBe(403);
    expect(readFileSyncOr(configPath)).toBe("");
  });

  it("the navigation names each section and its state", async () => {
    const nav = (await view()).nav as { id: string; label: string; hint: string | null }[];
    expect(nav.map((n) => [n.id, n.label, n.hint])).toEqual([
      ["general", "General", "System theme"],
      ["region", "Grid region", "FR"],
      ["limits", "Run limits", "defaults"],
      ["notifications", "Notifications", null],
      ["extension", "Browser extension", null],
    ]);
    writeFileSync(configPath, "TIDEGAP_UI_THEME=dark\nTIDEGAP_RETRIES_ANTHROPIC=2\n");
    const again = (await view()).nav as { id: string; hint: string | null }[];
    expect(again[0]!.hint).toBe("Dark theme");
    expect(again[2]!.hint).toBe("1 set here");
  });

  it("General carries the theme, the version, this page and help", async () => {
    const g = (await view()).general;
    expect(g.title).toBe("General");
    expect(g.appearance).toMatchObject({ label: "Appearance", theme: "system" });
    expect(g.version.value).toMatch(/^tidegap \d+\.\d+\.\d+/);
    expect(g.this_page.text).toMatch(/^Served by this (Mac|computer) only\. Its link works until Tidegap's page restarts\.$/);
    expect(g.help.links.map((l: { label: string }) => l.label)).toEqual(["Docs", "Keyboard shortcuts"]);
    ctx.caller = "macos";
    expect((await view()).general.this_page.text).toMatch(/^The Mac app opens this page/);
  });

  describe("Grid region", () => {
    it("automatic, from the time zone, with live data", async () => {
      const r = (await view()).region;
      expect(r).toMatchObject({ state: "automatic", zone: "FR", answer: "France (FR)", line: "From your time zone, Europe/Paris · live data from ENTSO-E" });
      expect(r.pills).toEqual([{ text: "Automatic", tone: "info" }]);
      expect(r.change).toEqual({ label: "Change region", state: { allowed: true } });
      expect(r.use_auto).toBeNull();
      expect(r.search.auto).toMatchObject({ value: "auto", label: "Automatic: France (FR), from your time zone", current: true });
      expect(r.search.items.length).toBe(regionCatalog().length);
      expect(r.notes).toEqual([]);
    });

    it("a search ranks codes first; Use and its outcome sentence come with each item", async () => {
      const r = (await view("&q=pol")).region;
      // The automatic choice stays at the top while something is typed; the count is the server's sentence.
      expect(r.search.auto).toMatchObject({ value: "auto", label: "Automatic: France (FR), from your time zone" });
      expect(r.search.count).toBe(`${r.search.items.length} grid ${r.search.items.length === 1 ? "zone matches" : "zones match"} “pol”.`);
      expect((await view("&q=PL")).region.search.count).toMatch(/^\d+ grid zones? match(es)? “PL”\.$/);
      expect((await view()).region.search.count).toBeNull();
      expect(r.search.items[0]).toEqual({
        value: "PL",
        label: "Poland (PL)",
        detail: "PSE · Electricity Maps, live",
        current: false,
        use: "Use Poland (PL)",
        done: "Grid region is now Poland (PL). Waiting tasks keep their hour; new hours use the new region.",
      });
      expect(r.search.note).toBe("Waiting tasks keep their hour; new hours use the new region.");
      expect(rankCatalog(regionCatalog(), "es")[0]!.zone).toBe("ES");
    });

    it("ranks an exact code first, then a start of a code or name, then the rest, each in catalog order", () => {
      const zone = (zone: string, name: string, operator = "") => ({ zone, name, country: zone.slice(0, 2), countryName: name, operator, dataSource: { id: "x", label: "x" } });
      const catalog = [zone("US-PJM", "Mid-Atlantic", "PJM ES"), zone("EE", "Estonia"), zone("ES", "Spain"), zone("DE", "Germany", "Elia ES"), zone("ES-IB", "Balearic")];
      expect(rankCatalog(catalog as never, " es ").map((z) => z.zone)).toEqual(["ES", "ES-IB", "EE", "US-PJM", "DE"]);
    });

    it("Atlantis answers the no-match sentence", async () => {
      const r = (await view("&q=Atlantis")).region;
      expect(r.search.items).toEqual([]);
      expect(r.search.count).toBeNull();
      expect(r.search.no_match).toBe("No grid zone matches “Atlantis”. Try a country, a zone code such as PL, or a grid operator such as PJM.");
    });

    it("set here offers Use automatic", async () => {
      writeFileSync(configPath, "TIDEGAP_DEFAULT_REGION=PL\n");
      const r = (await view()).region;
      expect(r).toMatchObject({ state: "set_here", answer: "Poland (PL)", line: "Live data from Electricity Maps", change: { label: "Change…" } });
      expect(r.pills[0]).toEqual({ text: "Set here", tone: "accent" });
      expect(r.use_auto).toMatchObject({ label: "Use automatic", value: "auto", state: { allowed: true } });
      expect(r.use_auto.done).toBe("Grid region is now automatic: France (FR), from your time zone. Waiting tasks keep their hour; new hours use the new region.");
    });

    it("started with --region: locked, with the reason and the start option under Details", async () => {
      writeFileSync(configPath, "TIDEGAP_DEFAULT_REGION=DE\n");
      region.flag = "PL";
      const r = (await view()).region;
      expect(r).toMatchObject({ state: "set_at_start", answer: "Poland (PL)", change: { label: "Change…", state: { allowed: false, reason: "Locked by the start option" } } });
      expect(r.pills[0]).toEqual({ text: "Set at start", tone: "warn" });
      expect(r.notes.map((n: { text: string }) => n.text)).toEqual([
        "Tidegap's page was started with a region, so this choice is locked until it restarts without one.",
        "Germany (DE), chosen here, applies once the start option is gone.",
      ]);
      expect(r.details).toEqual({ label: "Details", value: "tidegap ui --region PL" });
      expect(r.use_auto).toBeNull();
    });

    it("an approximate zone says so and links the region request", async () => {
      region.timeZone = "Europe/Kyiv";
      const r = (await view()).region;
      // The grid's name as the answer, its zone code as the tag (not a word pill).
      expect(r).toMatchObject({ state: "approximate", zone: "PL", answer: "Poland" });
      expect(r.pills).toEqual([{ text: "PL", tone: "info" }]);
      expect(r.line).toMatch(/^The .+ grid · from your time zone, Europe\/Kyiv$/);
      expect(r.notes[0].text).toMatch(/^Approximate: No Ukrainian grid data yet; .+ Pick yours if it differs\.$/);
      expect(r.notes[0].link.label).toBe("Not listed? Request your region");
    });

    it("the sample curve is said in words; the one way to the instructions is the folded How to add the key", async () => {
      region.credentials = {};
      const r = (await view()).region;
      expect(r.pills).toEqual([{ text: "Automatic", tone: "info" }, { text: "Sample curve", tone: "warn" }]);
      expect(r.line).toBe("From your time zone, Europe/Paris · sample curve");
      expect(r.notes.at(-1)).toEqual({
        text: "The hours come from a sample curve: synthetic, not a measurement. Live data needs a free ENTSO-E key.",
        tone: "warn",
        link: null,
      });
      expect(r.details).toMatchObject({ label: "How to add the key", folded: true, link: { label: "Where to get a key", href: "https://www.tidegap.com/docs#region" } });
      expect(r.details.value).toMatch(/^TIDEGAP_[A-Z_]+$/);
      expect(r.details.text).toBe(`Add ${r.details.value}=<your key> to Tidegap's key file. The next read of the grid uses it; nothing restarts.`);
    });
  });

  describe("Run limits", () => {
    const cell = (body: Record<string, any>, row: string, setting: string) =>
      (body.limits.rows as { key: string; cells: Record<string, any>[] }[]).find((r) => r.key === row)!.cells.find((c) => c.setting === setting || (c.applies === false && setting === "-"))!;

    it("value and source per cell; a dash where a limit does not apply; alike model rows merge", async () => {
      const l = (await view()).limits;
      expect(l.intro).toBe("What a run gets now. A task's or a job's own value wins over these. Click a value to change it.");
      expect(l.runner_column).toBe("Runner");
      expect(l.columns.map((c: { label: string }) => c.label)).toEqual(["Command time limit", "Model time limit", "Retries", "Wait before a retry"]);
      expect(l.rows.map((r: { label: string }) => r.label)).toEqual(["All runners", "Commands", "Claude Code", "Anthropic, OpenAI, Gemini, Ollama"]);
      const body = await view();
      expect(cell(body, "all", "command_timeout")).toMatchObject({ value: "30 min", source: "default" });
      // One value that fits a cell: the default most runners share; Claude Code's own is in the hint and in its row.
      const allLlm = cell(body, "all", "llm_timeout");
      expect(allLlm).toMatchObject({ value: "10 min", source: "default", tone: null });
      expect(allLlm.editor.use_default).toEqual({ label: "Use default (10 min)", state: { allowed: false, reason: "It uses the default now." } });
      expect(allLlm.editor.hint).toBe("A duration such as 90s, 30m, 1.5h or 2d. Without a value here, Claude Code uses its own default, 30 min.");
      expect(cell(body, "claude-code", "llm_timeout")).toMatchObject({ value: "30 min", source: "default", label: "Claude Code · model time limit" });
      // A runner value read from the All runners row says so.
      expect(cell(body, "anthropic,openai,gemini,ollama", "llm_timeout")).toMatchObject({ value: "10 min", source: "all runners" });
      expect(cell(body, "command", "retries")).toMatchObject({ value: "1", source: "all runners" });
      expect(cell(body, "all", "retries").editor.hint).toBe("A whole number from 0 to 10; 0 turns retries off.");
      expect(l.rows[1].cells[1]).toEqual({ applies: false, value: "—", source: "does not apply" });
      expect(l.ignored).toEqual([]);
    });

    it("each source: set here, all runners, default; the editor's words", async () => {
      writeFileSync(configPath, "TIDEGAP_RETRIES=3\nTIDEGAP_RETRIES_ANTHROPIC=2\nTIDEGAP_COMMAND_TIMEOUT=45m\nTIDEGAP_LLM_TIMEOUT_OLLAMA=none\n");
      const body = await view();
      expect(body.limits.rows.map((r: { label: string }) => r.label)).toEqual(["All runners", "Commands", "Claude Code", "Anthropic", "OpenAI, Gemini", "Ollama"]);
      expect(cell(body, "all", "retries")).toMatchObject({ value: "3", source: "set here", tone: "accent" });
      expect(cell(body, "anthropic", "retries")).toMatchObject({ value: "2", source: "set here", tone: "accent" });
      expect(cell(body, "openai,gemini", "retries").tone).toBeNull();
      expect(cell(body, "openai,gemini", "retries")).toMatchObject({ value: "3", source: "all runners" });
      // One setting for all runners: only the cell that owns it says "set here".
      expect(cell(body, "all", "command_timeout")).toMatchObject({ value: "45 min", source: "set here", tone: "accent" });
      expect(cell(body, "command", "command_timeout")).toMatchObject({ value: "45 min", source: "all runners", tone: null });
      expect(cell(body, "ollama", "llm_timeout")).toMatchObject({ value: "No limit", source: "set here" });
      const editor = cell(body, "openai,gemini", "llm_timeout").editor;
      expect(editor).toMatchObject({
        title: "OpenAI, Gemini · model time limit",
        hint: "A duration such as 90s, 30m, 1.5h or 2d.",
        draft: "10m",
        no_limit: { label: "No limit", warning: "A run with no time limit holds every other due task while it runs, for hours if it hangs.", save: "Save no limit", value: "none" },
        use_default: { label: "Use default (10 min)", state: { allowed: false, reason: "It uses the default now." } },
        write: { setting: "llm_timeout", runners: ["openai", "gemini"] },
      });
      expect(cell(body, "anthropic", "retries").editor.no_limit).toBeNull();
      expect(cell(body, "anthropic", "retries").editor.use_default).toEqual({ label: "Use default (3)", state: { allowed: true } });
    });

    it("a disabled Use default always carries the server's reason; a value set for all runners reaches Claude Code's model limit", async () => {
      for (const file of ["", "TIDEGAP_RETRIES=3\nTIDEGAP_LLM_TIMEOUT=20m\nTIDEGAP_COMMAND_TIMEOUT=45m\n", "TIDEGAP_LLM_TIMEOUT_CLAUDE_CODE=none\n"]) {
        writeFileSync(configPath, file);
        const body = await view();
        for (const row of body.limits.rows as { cells: Record<string, any>[] }[]) {
          for (const c of row.cells.filter((x) => x.applies)) {
            const st = c.editor.use_default.state;
            expect(st.allowed || (typeof st.reason === "string" && st.reason.length > 0)).toBe(true);
            expect(c.tone).toBe(c.source === "set here" ? "accent" : null);
          }
        }
      }
      writeFileSync(configPath, "TIDEGAP_LLM_TIMEOUT=20m\n");
      const body = await view();
      expect(cell(body, "all", "llm_timeout")).toMatchObject({ value: "20 min", source: "set here" });
      expect(cell(body, "all", "llm_timeout").editor.use_default).toEqual({ label: "Use default (10 min)", state: { allowed: true } });
      expect(cell(body, "claude-code", "llm_timeout")).toMatchObject({ value: "20 min", source: "all runners" });
    });

    it("an ignored line is said with its reason", async () => {
      writeFileSync(configPath, "TIDEGAP_RETRIES=ten\n");
      const l = (await view()).limits;
      expect(l.ignored).toHaveLength(1);
      expect(l.ignored[0]).toMatch(/^Ignored line in the settings file: “TIDEGAP_RETRIES=ten”: /);
    });

    it("an ignored line never shows a long value: it may be a key pasted into the wrong line", async () => {
      const secret = "sk-ant-api03-" + "x".repeat(40);
      writeFileSync(configPath, `TIDEGAP_LLM_TIMEOUT_ANTHROPIC_API_KEY=${secret}\n`);
      const body = await view();
      const said = JSON.stringify(body);
      expect(said).not.toContain("sk-ant");
      expect(said).not.toContain("xxxxxxxx");
      expect(body.limits.ignored).toHaveLength(1);
      expect(body.limits.ignored[0]).toMatch(/^Ignored line in the settings file: “TIDEGAP_LLM_TIMEOUT_ANTHROPIC_API_KEY=… \(53 characters, not shown\)”: /);
    });

    it("a save stores the typed value for each runner of the row, keeps every other line, and says what changes from when", async () => {
      writeFileSync(configPath, "# mine\nTIDEGAP_UI_THEME=dark\n", { mode: 0o600 });
      const out = await save({ setting: "llm_timeout", runners: ["openai", "gemini"], value: "45m" });
      expect(out.status).toBe(200);
      const b = out.body as Record<string, any>;
      expect(b.done).toBe("Model time limit for OpenAI, Gemini is now 45 min. Runs that start from now get it; running tasks keep theirs.");
      const text = readFileSync(configPath, "utf8");
      expect(text.startsWith("# mine\nTIDEGAP_UI_THEME=dark\n")).toBe(true);
      expect(text).toContain("TIDEGAP_LLM_TIMEOUT_OPENAI=45m");
      expect(text).toContain("TIDEGAP_LLM_TIMEOUT_GEMINI=45m");
      if (process.platform !== "win32") expect(statSync(configPath).mode & 0o777).toBe(0o600);
      expect(cell(b, "openai,gemini", "llm_timeout")).toMatchObject({ value: "45 min", source: "set here" });
      const reset = await save({ setting: "llm_timeout", runners: ["openai", "gemini"], value: null });
      expect((reset.body as { done: string }).done).toBe("Model time limit for OpenAI, Gemini uses the default again. Runs that start from now get it; running tasks keep theirs.");
      expect(readFileSync(configPath, "utf8")).toBe("# mine\nTIDEGAP_UI_THEME=dark\n");
      expect((await save({ setting: "command_timeout", runners: [], value: "none" })).status).toBe(200);
      expect(readFileSync(configPath, "utf8")).toContain("TIDEGAP_COMMAND_TIMEOUT=none");
    });

    it("0 and other refused values answer the editor's sentence and change nothing", async () => {
      const refused = async (body: Record<string, unknown>) => {
        const out = await save(body);
        expect(out.status).toBe(400);
        expect(readFileSyncOr(configPath)).toBe("");
        return (out.body as { error: string }).error;
      };
      expect(await refused({ setting: "llm_timeout", runners: ["claude-code"], value: "0" })).toBe("0 is not a time limit; use No limit instead.");
      expect(await refused({ setting: "llm_timeout", runners: [], value: "soon" })).toBe("Use a duration from 1s to 7d, such as 90s, 30m, 1.5h or 2d.");
      expect(await refused({ setting: "llm_timeout", runners: [], value: "9d" })).toBe("A time limit must be from 1s to 7d. For none, use No limit.");
      expect(await refused({ setting: "retries", runners: [], value: "11" })).toBe("Use a whole number from 0 to 10; 0 turns retries off.");
      expect(await refused({ setting: "retry_delay", runners: [], value: "none" })).toBe("Use a duration from 1s to 7d, such as 90s, 30m or 2h.");
      expect(await refused({ setting: "command_timeout", runners: ["command"], value: "5m" })).toBe("This limit is set for all runners only.");
      expect(await refused({ setting: "retries", runners: ["bard"], value: "1" })).toBe("Unknown runner.");
      expect(await refused({ setting: "nope", runners: [], value: "1" })).toBe("Unknown setting.");
      expect(await refused({ setting: "retries", runners: [], value: "1", extra: 1 })).toBe('The body must be {"setting", "runners", "value"}.');
    });

    it("saves are rate-limited per server", async () => {
      for (let i = 0; i < 30; i++) expect((await save({ setting: "retries", runners: [], value: String(i % 10) })).status).toBe(200);
      const out = await save({ setting: "retries", runners: [], value: "1" });
      expect(out.status).toBe(429);
    });

    it("limitText reads seconds as a person would", () => {
      expect(limitText({ value_s: 90 })).toBe("1 min 30 s");
      expect(limitText({ value_s: 5400 })).toBe("1 h 30 min");
      expect(limitText({ value_s: 172_800 })).toBe("2 days");
      expect(limitText({ value_s: "none" })).toBe("No limit");
      expect(limitText({ value: 0 })).toBe("0");
    });
  });
});

function readFileSyncOr(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
