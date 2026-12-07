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
      path: `/api/clients/${chrome.client.id}/revoke`,
      done: "Revoked “Chrome on this Mac”.",
      reason_with: null,
    });
    expect(v.tokens[2].revoke).toBeNull();
    expect(v.connect).toMatchObject({
      title: "Connect the browser extension",
      name: { label: "Name", note: "so you know it later", placeholder: "Chrome on this Mac", max: 64 },
      discard: { title: "Discard what you typed?", body: "Nothing in this form is saved yet.", keep: "Keep editing", discard: "Discard" },
      create: { label: "Create access token", state: { allowed: true }, method: "POST", path: "/api/clients", body: { kind: "extension" } },
    });
    expect(v.connect.created.hint).toBe("Shown only now. Copy it and paste it into the extension's options, under Access token.");
    expect(v.connect.created.copy_failed).toBe("Copy did not work here. The token is selected: copy it with the keyboard.");
    // The section's nav item from the same read: one connected extension.
    expect(v.nav).toEqual({ hint: "1", tone: null, aria: "1 browser extension connected" });
  });

  it("each live token's Revoke names its request; the page window has its reason nowhere to share", async () => {
    const chrome = add("Chrome on this Mac", "extension", T0 - DAY);
    const v = await view();
    expect(v.tokens[0].revoke).toMatchObject({ path: `/api/clients/${chrome.client.id}/revoke`, reason_with: null });
  });

  it("Create: the answer carries the card's title with the stored name; a refused name says so in plain words at the field, and the released error text stays", async () => {
    const made = await handleApi(ctx, "POST", "/api/clients", new URLSearchParams(), { name: "  Edge on this Mac  " });
    expect(made.status).toBe(201);
    const body = made.body as { token: string; title: string; client: { name: string } };
    secrets.push(body.token);
    expect(body.title).toBe("Access token for “Edge on this Mac”");
    expect(body.title).not.toContain(body.token);
    for (const name of ["", " ", "x".repeat(65)]) {
      const out = await handleApi(ctx, "POST", "/api/clients", new URLSearchParams(), { name });
      expect(out).toEqual({ status: 400, body: { error: "name must be 1 to 64 characters", code: "invalid", field: "name", line: "Give it a name of 1 to 64 characters." } });
    }
    expect(reg.list()).toHaveLength(1);
  });

  it("a token never used says so", async () => {
    add("Edge on this Mac", "extension", T0 - 3 * 60 * MIN);
    expect((await view()).tokens[0].line).toBe("Browser extension · added 3 h ago · never used");
  });

  it("in the Mac window Create and Revoke are grey with the reason", async () => {
    add("Chrome on this Mac", "extension", T0 - DAY);
    ctx.caller = "macos";
    const v = await view();
    // One sentence for both, worded for both.
    const reason = "Create and Revoke work in a browser only: this window uses the Mac app's own access. Open the page from tidegap ui in your browser.";
    expect(v.browser_only).toBe(reason);
    expect(v.connect.create.state).toEqual({ allowed: false, reason });
    expect(v.tokens[0].revoke.state).toEqual({ allowed: false, reason });
    // The reason is drawn once, above the list; each grey control points at it. No name to type there.
    expect(v.tokens[0].revoke.reason_with).toBe("browser_only");
    expect(v.connect.create.reason_with).toBe("browser_only");
    expect(v.connect.name).toBeNull();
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

  it("the section's nav item follows a Create and a Revoke, in the shape of the Settings nav", async () => {
    expect((await view()).nav).toEqual({ hint: null, tone: null, aria: "No browser extension connected" });
    const a1 = add("Chrome", "extension", T0 - DAY);
    add("Edge", "extension", T0 - DAY);
    expect((await view()).nav).toEqual({ hint: "2", tone: null, aria: "2 browser extensions connected" });
    reg.revoke(a1.client.id, new Date(T0));
    const settings = await handleApi(ctx, "GET", "/api/view/settings", new URLSearchParams("tz=Europe/Paris"));
    const item = (settings.body as { nav: { id: string }[] }).nav.find((n) => n.id === "extension")!;
    expect(item).toEqual({ id: "extension", label: "Browser extension", ...(await view()).nav });
    expect(item).toMatchObject({ hint: "1" });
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
