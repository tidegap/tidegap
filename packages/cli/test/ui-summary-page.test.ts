// `page` of `/api/summary` (redesign U44): which page the server serves, so the Mac app opens a
// notification's or the menu's link on that page's route.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";

const TOKEN = "summary-page-token-0123456789abc";

describe("page in /api/summary", () => {
  let dir: string;
  let ui: UiServer | undefined;
  let mac: string;
  let ext: string;

  async function start(next: boolean): Promise<UiServer> {
    vi.stubEnv("TIDEGAP_UI_NEXT", next ? "1" : "");
    ui = await startUiServer({
      token: TOKEN,
      port: 0,
      dbPath: join(dir, "queue.db"),
      stateDir: dir,
      assetDir: join(dir, "ui"),
      feed: mockGridFeed(),
      defaultRegion: "FR",
      region: { configPath: join(dir, "config"), timeZone: "Europe/Paris" },
      quota: () => ({}),
      daemonStatus: () => "unknown",
      pollMs: 20,
    });
    return ui;
  }

  const summary = async (server: UiServer, token: string) => {
    const res = await fetch(`${server.url}api/summary`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-summary-page-"));
    mkdirSync(join(dir, "ui", "next"), { recursive: true });
    writeFileSync(join(dir, "ui", "index.html"), "<!doctype html><title>old</title>");
    writeFileSync(join(dir, "ui", "next", "index.html"), "<!doctype html><title>next</title>");
    const registry = new ClientRegistry(dir);
    mac = registry.add({ name: "Mac", kind: "macos" }).token;
    ext = registry.add({ name: "Chrome", kind: "extension" }).token;
  });
  afterEach(async () => {
    await ui?.close();
    ui = undefined;
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("names the new page last when the server serves it", async () => {
    const body = await summary(await start(true), mac);
    expect(body.page).toBe("next");
    expect(Object.keys(body).at(-1)).toBe("page");
  });

  it("names the old page when the server serves it, to every client", async () => {
    const server = await start(false);
    expect((await summary(server, mac)).page).toBe("classic");
    expect((await summary(server, ext)).page).toBe("classic");
    expect((await summary(server, TOKEN)).page).toBe("classic");
  });
});
