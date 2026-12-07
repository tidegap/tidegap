/**
 * The Settings writes through the page server (redesign PR15): a run limit,
 * a region or a notification change forgets the shared readiness answer, so
 * the next status read probes anew, and tells every open page and Mac window
 * with a `settings` event, which names the section and nothing else. Opening
 * Settings never asks Telegram. Everything runs in a temporary folder against
 * the fake Telegram; no real service is called.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assessReadiness, mockGridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ReadinessRead } from "../src/ui/api.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import { startFakeTelegram, type FakeTelegram } from "../../core-ts/test/fixtures/fake-telegram.js";

const TOKEN = "settings-writes-page-token-0123456789";
const BOT_TOKEN = "123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOwXyZ";

describe("the Settings writes through the server", () => {
  let dir: string;
  let ui: UiServer | undefined;
  let tg: FakeTelegram;
  let reads: ReadinessRead[];
  let mac: string;
  let ext: string;

  const start = async () => {
    const assetDir = join(dir, "ui");
    mkdirSync(assetDir, { recursive: true });
    writeFileSync(join(assetDir, "index.html"), "<!doctype html><title>tidegap</title>");
    ui = await startUiServer({
      token: TOKEN,
      port: 0,
      dbPath: join(dir, "queue.db"),
      stateDir: dir,
      assetDir,
      feed: mockGridFeed(),
      defaultRegion: "FR",
      region: { configPath: join(dir, "config"), timeZone: "Europe/Paris" },
      quota: () => ({}),
      daemonStatus: () => "unknown",
      readiness: async (read) => {
        reads.push(read ?? {});
        return assessReadiness({ daemon: "loaded", lastTickAt: new Date().toISOString(), runners: null, pendingByProvider: {}, now: new Date() });
      },
      integrations: { envFile: join(dir, "env"), secretsFile: join(dir, "channel-secrets.json"), apiBase: tg.baseUrl, installListener: () => {}, platform: "linux", home: dir },
      pollMs: 20,
    });
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-settings-writes-"));
    reads = [];
    tg = await startFakeTelegram({ token: BOT_TOKEN, maxWaitMs: 50, botUsername: "river_tidegap_bot" });
    const registry = new ClientRegistry(dir);
    mac = registry.add({ name: "Mac", kind: "macos" }).token;
    ext = registry.add({ name: "Chrome", kind: "extension" }).token;
  });
  afterEach(async () => {
    await ui?.close();
    ui = undefined;
    await tg.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (path: string, method = "GET", body?: unknown, token = TOKEN, origin?: string) =>
    fetch(`${ui!.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(origin ? { origin } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  /** An open event stream of a second page (or the Mac window), read as text. */
  const stream = async (token: string) => {
    const ac = new AbortController();
    const res = await fetch(`${ui!.url}api/events`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    const s = {
      text: "",
      until: async (re: RegExp) => {
        while (!re.test(s.text)) s.text += new TextDecoder().decode((await reader.read()).value);
      },
      close: () => ac.abort(),
    };
    await s.until(/event: hello/);
    return s;
  };

  it("a run limit saved on one page reaches the other page and the Mac window, and the next status read is fresh", async () => {
    await start();
    const other = await stream(TOKEN);
    const window = await stream(mac);
    expect((await call("api/view/status")).status).toBe(200);
    expect(reads).toHaveLength(1);

    const saved = await call("api/view/limits", "POST", { setting: "retries", runners: [], value: "3" });
    expect(saved.status).toBe(200);
    for (const s of [other, window]) {
      await s.until(/event: settings/);
      expect(s.text).toContain('event: settings\ndata: {"section":"limits"}\n\n');
    }
    expect((await call("api/view/status")).status).toBe(200);
    expect(reads).toHaveLength(2);
    expect(reads[1]).toMatchObject({ fresh: true });
    other.close();
    window.close();
  });

  it("the two writes take the page and the Mac window only: an extension token or origin is refused before the body is read", async () => {
    await start();
    const extOrigin = "chrome-extension://abcdefghijklmnop";
    for (const path of ["api/view/limits", "api/view/telegram-events"]) {
      // A body the server would refuse as too large or of another type: the 403 comes first.
      const res = await fetch(`${ui!.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${ext}`, origin: extOrigin, "content-type": "text/plain" }, body: "x" });
      expect([path, res.status]).toEqual([path, 403]);
      expect([path, (await call(path, "POST", { setting: "retries", runners: [], value: "3" }, ext)).status]).toEqual([path, 403]);
      expect([path, (await call(path, "POST", { setting: "retries", runners: [], value: "3" }, mac, extOrigin)).status]).toEqual([path, 403]);
    }
    expect((await call("api/view/limits", "POST", { setting: "retries", runners: [], value: "3" }, mac)).status).toBe(200);
  });

  it("a refused save sends no event and keeps the readiness answer", async () => {
    await start();
    const other = await stream(TOKEN);
    expect((await call("api/view/status")).status).toBe(200);
    expect((await call("api/view/limits", "POST", { setting: "retries", runners: [], value: "11" })).status).toBe(400);
    // A later write that works: its event is the first one the stream gets.
    expect((await call("api/settings/region", "POST", { zone: "DE" })).status).toBe(200);
    await other.until(/event: settings/);
    expect(other.text.match(/event: settings/g)).toHaveLength(1);
    expect(other.text).toContain('data: {"section":"region"}');
    expect((await call("api/view/status")).status).toBe(200);
    expect(reads).toHaveLength(2);
    other.close();
  });

  it("Telegram's events and quiet hours: a notifications event; no chat id in it", async () => {
    await start();
    const other = await stream(TOKEN);
    // No chat paired: 409, no event.
    expect((await call("api/view/telegram-events", "POST", { quiet: "night" })).status).toBe(409);
    expect((await call("api/integrations/digest", "POST", { at: "08:30" })).status).toBe(200);
    await other.until(/event: settings/);
    expect(other.text.match(/event: settings/g)).toHaveLength(1);
    expect(other.text).toContain('data: {"section":"notifications"}');
    other.close();
  });

  it("Create and Revoke of an access token: an extension event on every open page; a refused name sends none", async () => {
    await start();
    const other = await stream(TOKEN);
    expect((await call("api/clients", "POST", { name: "" })).status).toBe(400);
    const made = await call("api/clients", "POST", { name: "Edge" });
    expect(made.status).toBe(201);
    const { client } = (await made.json()) as { client: { id: string } };
    await other.until(/event: settings/);
    expect(other.text.match(/event: settings/g)).toHaveLength(1);
    expect(other.text).toContain('event: settings\ndata: {"section":"extension"}\n\n');
    expect((await call(`api/clients/${client.id}/revoke`, "POST")).status).toBe(200);
    await other.until(/(event: settings[\s\S]*){2}/);
    // The event names the section only: no name, id or token.
    expect(other.text).not.toContain(client.id);
    expect(other.text).not.toContain("Edge");
    other.close();
  });

  it("an extension's stream gets no settings event, of any section; the page and the Mac window do", async () => {
    await start();
    const page = await stream(TOKEN);
    const window = await stream(mac);
    const extension = await stream(ext);
    const made = await call("api/clients", "POST", { name: "Edge" });
    expect(made.status).toBe(201);
    await page.until(/event: settings/);
    await window.until(/event: settings/);
    // The theme's event reaches every stream after the settings ones: by then the extension's would have come.
    expect((await call("api/settings/appearance", "POST", { theme: "dark" })).status).toBe(200);
    await extension.until(/event: appearance/);
    expect(extension.text).not.toContain("event: settings");
    expect(page.text).toContain('data: {"section":"extension"}');
    page.close();
    window.close();
    extension.close();
  });

  it("opening Settings with a saved bot token asks Telegram nothing; the Notifications section asks once", async () => {
    writeFileSync(join(dir, "env"), `TIDEGAP_TELEGRAM_BOT_TOKEN=${BOT_TOKEN}\n`, { mode: 0o600 });
    await start();
    const settings = await call("api/view/settings?tz=Europe/Paris");
    expect(settings.status).toBe(200);
    const body = (await settings.json()) as { nav: { id: string; aria: string }[] };
    expect(body.nav.find((n) => n.id === "notifications")).toMatchObject({ aria: "No channel set up" });
    expect(JSON.stringify(body)).not.toContain(BOT_TOKEN.split(":")[1]!);
    expect(tg.calls()).toHaveLength(0);

    const channels = (await (await call("api/view/channels?tz=Europe/Paris")).json()) as { channels: { kind: string; bot: string; lookup_error: string | null }[] };
    expect(tg.calls("getMe")).toHaveLength(1);
    expect(channels.channels.find((c) => c.kind === "telegram")).toMatchObject({ bot: "@river_tidegap_bot · token ends in wXyZ", lookup_error: null });
    // The answer is kept: Settings and the section again ask nothing more.
    await call("api/view/settings?tz=Europe/Paris");
    await call("api/view/channels?tz=Europe/Paris");
    expect(tg.calls("getMe")).toHaveLength(1);
  });

  it("a Telegram that does not answer: Settings opens at once, the section says so in a sentence", async () => {
    writeFileSync(join(dir, "env"), `TIDEGAP_TELEGRAM_BOT_TOKEN=${BOT_TOKEN}\n`, { mode: 0o600 });
    await tg.close();
    await start();
    expect((await call("api/view/settings?tz=Europe/Paris")).status).toBe(200);
    const res = await call("api/view/channels?tz=Europe/Paris");
    expect(res.status).toBe(200);
    const telegram = ((await res.json()) as { channels: { kind: string; bot: string; lookup_error: string | null }[] }).channels.find((c) => c.kind === "telegram");
    expect(telegram).toMatchObject({
      bot: "the bot · token ends in wXyZ",
      lookup_error: "Telegram did not answer just now, so the bot's name is missing. Open this section again to retry.",
    });
    tg = await startFakeTelegram({ token: BOT_TOKEN, maxWaitMs: 50, botUsername: "river_tidegap_bot" });
  });

});
