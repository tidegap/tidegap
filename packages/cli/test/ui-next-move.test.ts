/**
 * Move and undo on the new page (ui/next/move.js, undo.js): Move draws the
 * server's choices and its preview, checks nothing itself and hands the
 * server's undo on; a held act is sent only when its 5 seconds end, never
 * after Undo or ⌘Z, and right away when the page goes away.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom, texts } from "./fixtures/next-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const moveMod = (await import("../ui/next/move.js")) as Any;
const undoMod = (await import("../ui/next/undo.js")) as Any;
const api = (await import("../ui/next/api.js")) as Any;

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const send = (preset: string) => ({ method: "POST", path: "/api/tasks/t-1/postpone", body: { preset } });
/** `GET /api/view/move/t-1` as the server answers it. */
function moveAnswer(over: Any = {}): Any {
  return {
    version: 66,
    tz: "Europe/Paris",
    task_id: "t-1",
    title: "Move “Classify the open issues”",
    state: { allowed: true },
    presets: [
      { preset: "1h", label: "One hour later", time: "16:00", line: "Runs Sat 5 Dec at 16:00 · very clean 60 g/kWh", band: { band: "very_clean", word: "very clean" }, hours: [], state: { allowed: true }, undo: { line: "Moved to Sat 5 Dec · runs 16:00.", kept: "Kept “Classify”.", send: send("1h") } },
      { preset: "tonight", label: "Tonight", time: "22:00", line: "Runs Sun 6 Dec between 00:00 and 06:00", band: null, hours: [], state: { allowed: true }, undo: { line: "Moved to Sun 6 Dec.", kept: "Kept.", send: send("tonight") } },
      { preset: "after_limit_reset", label: "After the Claude limit resets", time: null, line: null, band: null, hours: null, state: { allowed: false, reason: "Tidegap does not know when your limit resets." }, act: { key: "connect_claude_code", label: "Connect it" } },
    ],
    pick: {
      label: "Pick a time…",
      modes: [
        { mode: "exact", label: "Exact", hint: "Runs at this exact time. No carbon choice.", fields: ["day", "time"] },
        { mode: "day", label: "Cleanest that day", hint: "Tidegap picks the cleanest forecast hour of that day.", fields: ["day"] },
        { mode: "before", label: "Cleanest before", hint: "Tidegap picks the cleanest hour between now and this time.", fields: ["day", "time"] },
      ],
      fields: { day: "Day", time: "Time", finish_by: "Finish by" },
      values: { day: "2026-12-05", time: "14:40", min_day: "2026-12-05", finish_by: { day: "2026-12-05", time: "23:59" } },
      cancel: "Cancel",
      go: "Move",
    },
    note: "These choices never move a task earlier. You can undo a move for 5 seconds.",
    ...over,
  };
}

function open(answer: Any, previews: (path: string) => Any = () => ({})) {
  const anchor = new FakeEl("button");
  doc.body.append(anchor);
  const gets: string[] = [];
  const chosen: Any[] = [];
  const acts: Any[] = [];
  const refused: Any[] = [];
  const apiStub = {
    get: async (path: string) => {
      gets.push(path);
      if (answer instanceof Error) throw answer;
      return path.includes("mode=") ? previews(path) : answer;
    },
  };
  const opening = moveMod.openMove(anchor, "t-1", { api: apiStub, refused: (l: string, e: Error) => refused.push([l, e.message]), words: WORDS, label: "Move…" }, { onChoose: (u: Any) => chosen.push(u), onAct: (a: Any) => acts.push(a.key), onClose: () => {} });
  return { opening, anchor, gets, chosen, acts, refused };
}

const items = () => doc.body.querySelectorAll(".pop .mi");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Move", () => {
  it("draws the server's presets with their times and lines; a grey one keeps its reason and its act; the note as sent", async () => {
    const { opening, gets, acts } = open(moveAnswer());
    expect(doc.body.querySelector(".pop .skel")).not.toBeNull();
    await opening;
    expect(gets[0]).toMatch(/^\/api\/view\/move\/t-1/);
    expect(doc.body.querySelector(".pop .mh")!.textContent).toBe("Move “Classify the open issues”");
    const lines = items().map((mi) => texts(mi));
    expect(lines[0]).toEqual(["One hour later", "16:00", "Runs Sat 5 Dec at 16:00 · very clean 60 g/kWh"]);
    expect(items()[2]!.getAttribute("aria-disabled")).toBe("true");
    expect(lines[2]).toEqual(["After the Claude limit resets", "—", "Tidegap does not know when your limit resets.", "Connect it"]);
    items()[2]!.querySelector(".lnk")!.click();
    expect(acts).toEqual(["connect_claude_code"]);
    expect(doc.body.querySelector(".pop .mvn")!.textContent).toBe(moveAnswer().note);
  });

  it("draws no note the server does not send", async () => {
    const { opening } = open(moveAnswer({ note: null }));
    await opening;
    expect(doc.body.querySelector(".pop .mvn")).toBeNull();
  });

  it("a preset hands its undo on and closes; nothing is sent here", async () => {
    const { opening, chosen } = open(moveAnswer());
    await opening;
    items()[0]!.click();
    expect(chosen).toEqual([moveAnswer().presets[0].undo]);
    expect(doc.body.querySelector(".pop")).toBeNull();
  });

  it("Pick a time: the server's preview; its refusal under the field with Move grey and its reason; an accepted time moves", async () => {
    const refusedPreview = { mode: "exact", line: null, band: null, error: { field: "time", text: "That time has passed. Pick a time after 11:40." }, go: { allowed: false, reason: "Move needs a later time" } };
    const okPreview = { mode: "exact", line: "Runs Sun 6 Dec at 10:00.", band: null, error: null, go: { allowed: true }, undo: { line: "Moved to Sun 6 Dec · runs 10:00.", kept: "Kept.", send: { method: "POST", path: "/api/tasks/t-1/reschedule", body: { at: "2026-12-06T09:00:00.000Z" } } } };
    let next: Any = refusedPreview;
    const { opening, gets, chosen } = open(moveAnswer(), () => next);
    await opening;
    items().at(-1)!.click();
    await flush();
    expect(gets.at(-1)).toMatch(/mode=exact&day=2026-12-05&time=14%3A40/);
    const pop = doc.body.querySelector(".pop")!;
    expect(pop.querySelector(".fld .err")!.textContent).toBe("That time has passed. Pick a time after 11:40.");
    const move = pop.querySelectorAll(".mvb button").at(-1)!;
    expect(move.getAttribute("aria-disabled")).toBe("true");
    expect(pop.querySelector(".mvb .why")!.textContent).toBe("Move needs a later time");
    move.click();
    expect(chosen).toEqual([]);
    // A new day: the page sends it as typed; the server decides.
    vi.useFakeTimers();
    next = okPreview;
    const day = pop.querySelector("input[type=date]")!;
    day.value = "2026-12-06";
    day.fire("input");
    vi.advanceTimersByTime(moveMod.PREVIEW_WAIT_MS);
    vi.useRealTimers();
    await flush();
    expect(gets.at(-1)).toMatch(/day=2026-12-06/);
    expect(pop.querySelector(".mvp .call")!.textContent).toBe("Runs Sun 6 Dec at 10:00.");
    pop.querySelectorAll(".mvb button").at(-1)!.click();
    expect(chosen).toEqual([okPreview.undo]);
  });

  it("the third way asks with the finish-by values and no other check", async () => {
    const { opening, gets } = open(moveAnswer(), () => ({ mode: "before", line: "ok", error: null, go: { allowed: true } }));
    await opening;
    items().at(-1)!.click();
    await flush();
    doc.body.querySelectorAll(".pop .seg button")[2]!.click();
    await flush();
    expect(gets.at(-1)).toMatch(/mode=before&day=2026-12-05&time=23%3A59/);
    expect(texts(doc.body.querySelector(".pop .mvf")!)[0]).toBe("Finish by");
  });

  it("a failed load is a refusal toast, not an empty popover", async () => {
    const { opening, refused } = open(new Error("This task cannot move."));
    expect(await opening).toBeNull();
    expect(doc.body.querySelector(".pop")).toBeNull();
    expect(refused).toEqual([["Move…", "This task cannot move."]]);
  });
});

describe("undo", () => {
  function setup() {
    const shown: Any[] = [];
    const sent: Any[] = [];
    const listeners: Record<string, () => void> = {};
    const win = { addEventListener: (t: string, fn: () => void) => (listeners[t] = fn) };
    const toasts = {
      show: (t: Any) => {
        shown.push(t);
        return { dismiss: () => {} };
      },
    };
    const u = undoMod.createUndo({ toasts, words: WORDS, send: async (req: Any) => (sent.push(req), {}), win });
    return { u, shown, sent, listeners };
  }
  const act = (over: Any = {}) => ({ id: "t-1", line: "Cancelled “A”.", kept: "Kept “A”.", send: { method: "POST", path: "/api/tasks/t-1/cancel", body: { waiting: true } }, ...over });

  it("holds the act 5 seconds behind the server's line with Undo; sends it once the bar ends", async () => {
    const { u, shown, sent } = setup();
    const onSent = vi.fn();
    u.hold(act({ onSent }));
    expect(shown[0].text).toBe("Cancelled “A”.");
    expect([shown[0].undo.label, shown[0].undo.total]).toEqual([WORDS.acts.undo, undoMod.UNDO_MS]);
    expect(sent).toEqual([]);
    expect(u.holds("t-1")).not.toBeNull();
    shown[0].undo.onExpire();
    await flush();
    expect(sent).toEqual([act().send]);
    expect(onSent).toHaveBeenCalledOnce();
    expect(u.holds("t-1")).toBeNull();
  });

  it("Undo and ⌘Z send nothing and say the server's kept; ⌘Z takes the last act held", async () => {
    const { u, shown, sent } = setup();
    const first = vi.fn();
    const second = vi.fn();
    u.hold(act({ onUndo: first }));
    u.hold(act({ id: "t-2", line: "Moved.", kept: "Kept “B”.", onUndo: second }));
    expect(u.undoLast()).toBe(true);
    expect(second).toHaveBeenCalledOnce();
    expect(shown.at(-1)).toEqual({ text: "Kept “B”." });
    shown[0].undo.onUndo();
    expect(first).toHaveBeenCalledOnce();
    expect(u.undoLast()).toBe(false);
    shown[0].undo.onExpire();
    await flush();
    expect(sent).toEqual([]);
  });

  it("a refusal when the bar ends reaches onRefused", async () => {
    const shown: Any[] = [];
    const u = undoMod.createUndo({
      toasts: { show: (t: Any) => (shown.push(t), { dismiss() {} }) },
      words: WORDS,
      send: async () => {
        throw new Error("It started before the undo time ended, so it was not cancelled.");
      },
      win: {},
    });
    const onRefused = vi.fn();
    u.hold(act({ onRefused }));
    shown[0].undo.onExpire();
    await flush();
    expect((onRefused.mock.calls[0]![0] as Error).message).toBe("It started before the undo time ended, so it was not cancelled.");
  });

  it("the page going away sends every held act now, with keepalive", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    api.setToken("tok");
    const { u, shown, listeners } = setup();
    u.hold(act());
    listeners.pagehide!();
    expect(fetch).toHaveBeenCalledOnce();
    const [path, init] = fetch.mock.calls[0] as unknown as [string, Any];
    expect([path, init.method, init.keepalive, init.body]).toEqual(["/api/tasks/t-1/cancel", "POST", true, JSON.stringify({ waiting: true })]);
    // Sent: the end of the bar sends it no second time.
    shown[0].undo.onExpire();
    await flush();
    expect(fetch).toHaveBeenCalledOnce();
    api.setToken(null);
  });
});
