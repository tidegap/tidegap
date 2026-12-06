/**
 * `GET /api/view/tokens` (redesign U41): Settings › Browser extension per
 * caller, on a client registry in a temporary folder. No token or hash may
 * appear in an answer. Time is injected.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleApi, type ApiContext } from "../src/ui/api.js";
import { ClientRegistry, CLIENTS_FILE } from "../src/ui/clients.js";

/** Sat 5 Dec 2026, 14:32 in Paris. */
const T0 = Date.parse("2026-12-05T13:32:00.000Z");
const MIN = 60_000;
const DAY = 86_400_000;

describe("the tokens view", () => {
  let dir: string;
  let store: TaskStore;
  let reg: ClientRegistry;
  let ctx: ApiContext;
  let secrets: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-view-tokens-"));
    store = new TaskStore({ dbPath: join(dir, "queue.db") });
    reg = new ClientRegistry(dir);
    secrets = [];
    ctx = {
      store,
      dbPath: ":memory:",
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      now: () => new Date(T0),
      caller: "page",
      clients: reg,
    };
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (name: string, kind: "extension" | "macos", at: number) => {
    const out = reg.add({ name, kind }, new Date(at));
    secrets.push(out.token, out.token.slice(4));
    return out;
  };
  const view = async () => {
    const out = await handleApi(ctx, "GET", "/api/view/tokens", new URLSearchParams("tz=Europe/Paris"));
    expect(out.status).toBe(200);
    const text = JSON.stringify(out.body);
    for (const s of secrets) expect(text).not.toContain(s);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
    return out.body as Record<string, any>;
  };

  it("an extension token gets 403", async () => {
    ctx.caller = "extension";
    expect((await handleApi(ctx, "GET", "/api/view/tokens", new URLSearchParams())).status).toBe(403);
  });

  it("extension, Mac and revoked tokens, with when each was added and last used", async () => {
    const chrome = add("Chrome on this Mac", "extension", T0 - 2 * DAY);
    add("Tidegap for Mac", "macos", Date.parse("2026-11-14T10:00:00.000Z"));
    const firefox = add("Firefox on the old laptop", "extension", T0 - 20 * DAY);
    reg.verify(chrome.token, new Date(T0 - 5 * MIN));
    reg.verify(secrets[2]!, new Date(T0 - 30_000));
    reg.revoke(firefox.client.id, new Date("2026-12-01T09:00:00.000Z"));
    const v = await view();
    expect(v.title).toBe("Browser extension");
    expect(v.intro).toBe("The extension shows your queue in the browser toolbar. It can move, cancel and run tasks and pause jobs; it cannot reply, edit jobs or open Settings.");
    expect(v.tokens.map((t: { name: string; state: string; state_label: string | null; line: string }) => [t.name, t.state, t.state_label, t.line])).toEqual([
      ["Chrome on this Mac", "active", null, "Browser extension · added 2 days ago · last used 5 min ago"],
      ["Tidegap for Mac", "active", null, "Mac app · paired by itself on 14 Nov · in use now"],
      ["Firefox on the old laptop", "revoked", "Revoked", "Revoked 1 Dec · its token no longer works"],
    ]);
    expect(v.tokens[0].revoke).toEqual({
      label: "Revoke…",
      state: {
        allowed: true,
        confirm: {
          title: "Revoke “Chrome on this Mac”?",
          body: "Its access token stops working on its next request. To use the extension again, connect it again for a new token.",
          keep: "Keep",
          go: "Revoke",
        },
      },
      done: "Revoked “Chrome on this Mac”.",
    });
    expect(v.tokens[2].revoke).toBeNull();
    expect(v.connect).toMatchObject({ title: "Connect the browser extension", name_label: "Name so you know it later", create: { label: "Create access token", state: { allowed: true }, body: { kind: "extension" } } });
    expect(v.connect.created.hint).toBe("Shown only now. Copy it and paste it into the extension's options, under Access token.");
  });

  it("a token never used says so", async () => {
    add("Edge on this Mac", "extension", T0 - 3 * 60 * MIN);
    expect((await view()).tokens[0].line).toBe("Browser extension · added 3 h ago · never used");
  });

  it("in the Mac window Create and Revoke are grey with the reason", async () => {
    add("Chrome on this Mac", "extension", T0 - DAY);
    ctx.caller = "macos";
    const v = await view();
    const reason = "Works in a browser only: this window uses the Mac app's own access. Open the page from tidegap ui in your browser.";
    expect(v.connect.create.state).toEqual({ allowed: false, reason });
    expect(v.tokens[0].revoke.state).toEqual({ allowed: false, reason });
  });

  it("no token yet; an unreadable registry says why", async () => {
    let v = await view();
    expect(v.tokens).toEqual([]);
    expect(v.empty).toBe("No access token yet. Connect the browser extension below.");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, CLIENTS_FILE), "{not json");
    v = await view();
    expect(v.error).toBe("Tidegap cannot read its list of access tokens. Run tidegap clients list in a terminal to see why.");
    expect(v.empty).toBeNull();
  });

  it("the Settings navigation counts the connected extensions", async () => {
    add("Chrome on this Mac", "extension", T0 - DAY);
    add("Tidegap for Mac", "macos", T0 - DAY);
    const out = await handleApi(ctx, "GET", "/api/view/settings", new URLSearchParams("tz=Europe/Paris"));
    const nav = (out.body as { nav: { id: string; hint: string | null; aria: string }[] }).nav.find((n) => n.id === "extension")!;
    expect(nav).toMatchObject({ hint: "1", aria: "1 browser extension connected" });
    // The registry file is only read.
    expect(readFileSync(join(dir, CLIENTS_FILE), "utf8")).toContain("Chrome on this Mac");
  });
});
