/** The usage dialog's Claude setup slot (`fillSetup`) for each reading source: none, the status line, OAuth. */

import { beforeEach, describe, expect, it, vi } from "vitest";

import { FakeElement, installFakeDom, textOf, walk } from "./fixtures/fake-dom.js";

/** The `GET /api/usage/statusline` answer of the next read; a function throws. */
let answer: unknown;
const statusline = async () => (typeof answer === "function" ? (answer as () => never)() : answer);
vi.mock("../ui/api.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../ui/api.js")>();
  return { ...real, api: { ...real.api, statusline: () => statusline() } };
});

installFakeDom();
const { fillSetup, usageView } = await import("../ui/usage.js");

const NOT_SENT = "Claude Code does not send its limits to Tidegap yet.";
const OAUTH =
  "Other way: set TIDEGAP_USAGE_OAUTH=1 in ~/.tidegap/config; Tidegap then reads Anthropic's usage API with your Claude Code login (off by default).";
const NOW = Date.parse("2026-12-03T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** A usage/v1 document whose Claude reading came from `source`; `null` = no reading at all. */
function doc(source: "statusline" | "oauth" | null, stale = false) {
  const claude =
    source === null
      ? { status: "unavailable", error: { cause: "no_data", message: "no reading" } }
      : { status: "ok", source, stale, fetched_at: iso(NOW - 60_000), scoped: [], five_hour: { pct: 40, resets_at: iso(NOW + 3_600_000) }, seven_day: null };
  return { schema: "usage/v1", claude, line: "" };
}
const setupOf = (d: unknown) => (usageView(d, NOW).sections[0] as { setup?: string }).setup;
const st = (state: string) => ({ state, settings: "~/.claude/settings.json", command: "tidegap usage install-hook" });

async function filled(setup: string): Promise<{ paragraphs: string[]; buttons: string[] }> {
  const slot = new FakeElement("div");
  await fillSetup(slot, setup);
  const els = walk([slot]).els;
  return { paragraphs: els.filter((e) => e.tagName === "p").map(textOf), buttons: els.filter((e) => e.tagName === "button").map(textOf) };
}

describe("fillSetup", () => {
  beforeEach(() => (answer = undefined));

  it("no reading: the slot says what is missing and offers Connect, even when the hook is connected", async () => {
    expect(setupOf(doc(null))).toBe("no_reading");
    answer = st("absent");
    expect(await filled("no_reading")).toEqual({ paragraphs: [NOT_SENT, OAUTH], buttons: ["Connect Claude Code"] });
    answer = st("connected");
    expect(await filled("no_reading")).toEqual({ paragraphs: ["Connected. Limits appear after Claude Code's next reply.", OAUTH], buttons: [] });
  });

  it("an old status line reading: a working hook needs nothing; a hook of an old install offers Reconnect", async () => {
    expect(setupOf(doc("statusline"))).toBeUndefined();
    expect(setupOf(doc("statusline", true))).toBe("stale");
    answer = st("connected");
    expect(await filled("stale")).toEqual({ paragraphs: [], buttons: [] });
    answer = st("stale");
    expect(await filled("stale")).toEqual({ paragraphs: ["The Tidegap hook points at an old install.", OAUTH], buttons: ["Reconnect"] });
  });

  it("an OAuth reading, fresh or old, has no setup slot", () => {
    expect(setupOf(doc("oauth"))).toBeUndefined();
    expect(setupOf(doc("oauth", true))).toBeUndefined();
  });

  it("a failed read of the status line settings says so, with no command", async () => {
    answer = () => {
      throw new Error("the read failed");
    };
    expect(await filled("no_reading")).toEqual({ paragraphs: ["Could not read Claude Code's status line settings."], buttons: [] });
  });
});
