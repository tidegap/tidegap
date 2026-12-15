/**
 * Serving `/` paints the stored theme without reading the config file on
 * every request: the server keeps the theme it read and only stats the file;
 * a changed file is read once, on the next request.
 */

import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mockGridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Appearance, THEME_SETTING_KEY } from "../src/ui/appearance.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, readFileSync: vi.fn(real.readFileSync) };
});

const TOKEN = "appearance-kept-token-0123456789";

describe("the kept theme", () => {
  let dir: string;
  let config: string;
  let ui: UiServer | undefined;
  const reads = () => vi.mocked(fs.readFileSync).mock.calls.filter(([p]) => p === config).length;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-appearance-kept-"));
    config = join(dir, "config");
    writeFileSync(config, `${THEME_SETTING_KEY}=dark\n`);
    vi.mocked(fs.readFileSync).mockClear();
  });
  afterEach(async () => {
    await ui?.close();
    ui = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("two reads of an unchanged file read it once; a changed file is read again", () => {
    const appearance = new Appearance({ configPath: config });
    expect(appearance.theme()).toBe("dark");
    expect(appearance.theme()).toBe("dark");
    expect(reads()).toBe(1);
    writeFileSync(config, `${THEME_SETTING_KEY}=light\n`);
    expect(appearance.theme()).toBe("light");
    expect(reads()).toBe(2);
  });

  it("two opens of / with an unchanged file read it once in total; a changed file shows on the next open", async () => {
    mkdirSync(join(dir, "ui"));
    writeFileSync(join(dir, "ui", "index.html"), '<!doctype html>\n<html lang="en" data-theme="system">\n<title>page</title>');
    ui = await startUiServer({
      token: TOKEN,
      port: 0,
      dbPath: join(dir, "queue.db"),
      stateDir: dir,
      assetDir: join(dir, "ui"),
      feed: mockGridFeed(),
      defaultRegion: "FR",
      region: { configPath: config, timeZone: "Europe/Paris" },
      quota: () => ({}),
      daemonStatus: () => "unknown",
      pollMs: 20,
    });
    const port = ui.port;
    const page = () =>
      new Promise<string>((ok, fail) => {
        request({ host: "127.0.0.1", port, path: "/" }, (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => ok(body));
        })
          .on("error", fail)
          .end();
      });
    expect(await page()).toContain('data-theme="dark"');
    expect(await page()).toContain('data-theme="dark"');
    expect(reads()).toBe(1);
    writeFileSync(config, `${THEME_SETTING_KEY}=light\n`);
    expect(await page()).toContain('data-theme="light"');
    expect(reads()).toBe(2);
  });
});
