/**
 * The release check's sentence on the page (updates plan U5): Settings ›
 * General shows the installed version and the sentence for each state, the
 * needs-you view carries the callout's line for a newer release or a
 * restart (KTD14), and
 * the summary's `lines.update` says the same words. The `update` field is
 * injected: no cache file, no network.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import type { UpdateView } from "../src/update/cache.js";
import { UPDATE_WORDS, updateLine, updateSentence } from "../src/ui/views/words.js";

const T0 = Date.parse("2026-12-05T13:32:00.000Z");
const CHECKED = "2026-12-05T10:32:00.000Z";

const BASE: UpdateView = { state: "current", running: "0.34.1", installed: "0.34.1", latest: "0.34.1", checked_at: CHECKED, restart_needed: false, command: "tidegap update", run: null };
const NEWER: UpdateView = { ...BASE, state: "newer", latest: "0.35.0" };
const CURRENT: UpdateView = BASE;
const OFF: UpdateView = { ...BASE, state: "off", latest: null, checked_at: null };
const UNKNOWN: UpdateView = { ...BASE, state: "unknown", latest: null, checked_at: null };
const RESTART: UpdateView = { ...BASE, installed: "0.35.0", latest: "0.35.0", restart_needed: true };

describe("the update sentence", () => {
  it("newer names the new version, the installed version and the field's command (R2, AE1)", () => {
    expect(updateSentence(NEWER)).toBe("Tidegap 0.35.0 is out. You have 0.34.1. Run tidegap update.");
  });

  it("newer without a command reads well and names no command", () => {
    const line = updateSentence({ ...NEWER, command: null })!;
    expect(line).toBe("Tidegap 0.35.0 is out. You have 0.34.1. Update it the way you installed it.");
    expect(line).not.toMatch(/\bRun\b|tidegap update/);
    // The wire leaves an absent key out: absent reads as null.
    const { command: _drop, ...absent } = NEWER;
    expect(updateSentence(absent)).toBe(line);
  });

  it("current, off, unknown and restart_needed each have their sentence", () => {
    expect(updateSentence(CURRENT)).toBe(UPDATE_WORDS.current);
    expect(updateSentence(OFF)).toMatch(/^The release check is off: TIDEGAP_UPDATE_CHECK or DO_NOT_TRACK is set\. To turn it on, /);
    expect(updateSentence(UNKNOWN)).toMatch(/^Tidegap could not reach the npm registry yet/);
    expect(updateSentence(RESTART)).toBe("Tidegap 0.35.0 is installed, but this page server still runs 0.34.1. Restart it: quit and reopen tidegap ui or the Mac app.");
  });

  it("no field, a newer state without a version or a state this release does not know gives no sentence", () => {
    expect(updateSentence(undefined)).toBeNull();
    expect(updateSentence({ ...NEWER, latest: null })).toBeNull();
    const { installed: _installed, ...noInstalled } = NEWER;
    expect(updateSentence(noInstalled)).toBeNull();
    expect(updateSentence({ ...BASE, state: "later-state" })).toBeNull();
  });

  it("lines.update and the callout are newer or a restart; the restart sentence when both", () => {
    expect([NEWER, CURRENT, OFF, UNKNOWN, RESTART].map(updateLine)).toEqual([updateSentence(NEWER), null, null, null, updateSentence(RESTART)]);
    expect(updateLine({ ...RESTART, state: "newer", latest: "0.36.0" })).toBe(updateSentence(RESTART));
    // A restart without both versions has no restart sentence, so no line (never "This is the newest release.").
    expect(updateLine({ state: "current", restart_needed: true })).toBeNull();
  });
});

describe("the page's answers", () => {
  let dir: string;
  let store: TaskStore;
  let ctx: ApiContext;
  let field: UpdateView | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-update-lines-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    field = NEWER;
    ctx = {
      store,
      dbPath: ":memory:",
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(T0),
      caller: "page",
      update: () => {
        if (!field) throw new Error("cache unreadable");
        return field;
      },
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const body = async (path: string) => {
    const out = await handleApi(ctx, "GET", path, new URLSearchParams("tz=Europe/Paris"));
    expect(out.status).toBe(200);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return out.body as any;
  };
  const general = async () => (await body("/api/view/settings")).general;
  const calloutLine = async () => (await body("/api/view/needs-you")).update_line;

  it("newer → the Version row, the Update row and the callout", async () => {
    const g = await general();
    expect(g.version).toEqual({ label: "Version", value: "tidegap 0.34.1" });
    expect(g.update).toEqual({ label: "Update", text: "Tidegap 0.35.0 is out. You have 0.34.1. Run tidegap update.", run: null, button: { label: "Update", busy: "Updating\u2026", disabled: false }, step: null });
    expect(await calloutLine()).toBe("Tidegap 0.35.0 is out. You have 0.34.1. Run tidegap update.");
  });

  it("a live run greys the button and shows its step; an ended run shows its line; no command → the step and no button", async () => {
    field = { ...NEWER, run: { state: "running", target: "0.35.0", step: "install", line: "", started_at: CHECKED, ended_at: null } };
    expect(await general()).toMatchObject({ update: { run: { state: "running", text: "Updating to 0.35.0: install." }, button: { disabled: true } } });
    field = { ...NEWER, run: { state: "running", target: "", step: "starting", line: "Starting the update.", started_at: CHECKED, ended_at: null } };
    expect((await general()).update.run.text).toBe("Starting the update.");
    field = { ...NEWER, run: { state: "failed", target: "0.35.0", step: "install", line: "npm failed.", started_at: CHECKED, ended_at: CHECKED } };
    expect((await general()).update).toMatchObject({ run: { state: "failed", text: "npm failed." }, button: { disabled: false } });
    field = { ...NEWER, command: null };
    const printed = (await general()).update;
    expect(printed.button).toBeNull();
    expect(typeof printed.step).toBe("string");
    field = CURRENT;
    expect((await general()).update).toMatchObject({ button: null, step: null });
  });

  it("current → the row only, no callout", async () => {
    field = CURRENT;
    expect((await general()).update.text).toBe(UPDATE_WORDS.current);
    expect(await calloutLine()).toBeUndefined();
  });

  it("off → the row says how to turn it on, no callout", async () => {
    field = OFF;
    expect((await general()).update.text).toMatch(/To turn it on, remove that key from the environment and from ~\/\.config\/tidegap\/env\.$/);
    expect(await calloutLine()).toBeUndefined();
  });

  it("unknown → the could-not-reach sentence, no callout", async () => {
    field = UNKNOWN;
    expect((await general()).update.text).toBe(UPDATE_WORDS.unknown);
    expect(await calloutLine()).toBeUndefined();
  });

  it("restart_needed → the restart sentence, the installed version and the callout", async () => {
    field = RESTART;
    const g = await general();
    expect(g.version.value).toBe("tidegap 0.35.0");
    expect(g.update.text).toMatch(/^Tidegap 0\.35\.0 is installed, but this page server still runs 0\.34\.1\. Restart it/);
    expect(await calloutLine()).toBe(g.update.text);
    // A newer release and a restart: the callout says the restart.
    field = { ...RESTART, state: "newer", latest: "0.36.0" };
    expect(await calloutLine()).toBe(g.update.text);
  });

  it("a server without the field, or a failed read: the version as before, no Update row, no callout", async () => {
    field = undefined;
    const g = await general();
    expect(g.version.value).toMatch(/^tidegap \d+\.\d+\.\d+/);
    expect(g.update).toBeNull();
    expect(await calloutLine()).toBeUndefined();
    delete ctx.update;
    expect((await general()).update).toBeNull();
  });

  it("the summary's lines.update says the callout's words; absent when nothing is to say", async () => {
    const s = await body("/api/summary");
    expect(s.lines.update).toBe("Tidegap 0.35.0 is out. You have 0.34.1. Run tidegap update.");
    expect(s.update).toMatchObject({ state: "newer", latest: "0.35.0", command: "tidegap update" });
    field = RESTART;
    expect((await body("/api/summary")).lines.update).toMatch(/^Tidegap 0\.35\.0 is installed/);
    field = CURRENT;
    expect("update" in (await body("/api/summary")).lines).toBe(false);
    ctx.caller = "extension";
    field = NEWER;
    expect((await body("/api/summary")).lines.update).toBe("Tidegap 0.35.0 is out. You have 0.34.1. Run tidegap update.");
  });
});
