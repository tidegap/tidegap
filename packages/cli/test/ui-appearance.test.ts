/**
 * The theme setting: stored by the server beside the grid region, read by
 * every page and the Mac window, painted from the first byte of the new
 * page, and announced to open pages with an `appearance` event. The old page
 * and released clients never see it.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { mockGridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postBodyKind } from "../src/ui/api.js";
import { Appearance, readTheme, THEME_SETTING_KEY, THEME_WRITES_PER_MINUTE } from "../src/ui/appearance.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";

const MACHINE = process.platform === "darwin" ? "Mac" : "computer";
const TOKEN = "appearance-page-token-0123456789";

describe("Appearance", () => {
  let dir: string;
  let config: string;
  let changes: string[];
  let appearance: Appearance;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-appearance-"));
    config = join(dir, ".tidegap", "config");
    changes = [];
    appearance = new Appearance({ configPath: config, onChange: (t) => changes.push(t) });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads System with nothing stored, and the words of the choice", () => {
    expect(appearance.handle("GET", {})).toEqual({
      status: 200,
      body: {
        theme: "system",
        choices: [
          { value: "system", label: "System" },
          { value: "light", label: "Light" },
          { value: "dark", label: "Dark" },
        ],
        note: `Saved in Tidegap, so the ${MACHINE} window and every browser use it.`,
        system_now: { light: `System follows the ${MACHINE}: now light.`, dark: `System follows the ${MACHINE}: now dark.` },
      },
    });
  });

  it("stores each value beside the other settings, keeps their lines, and System removes the line", () => {
    mkdirSync(join(dir, ".tidegap"));
    writeFileSync(config, "TIDEGAP_DEFAULT_REGION=PL\n");
    for (const theme of ["dark", "light"] as const) {
      expect(appearance.handle("POST", { theme })).toMatchObject({ status: 200, body: { theme } });
      expect(appearance.handle("GET", {})).toMatchObject({ body: { theme } });
    }
    expect(readFileSync(config, "utf8")).toBe(`TIDEGAP_DEFAULT_REGION=PL\n${THEME_SETTING_KEY}=light\n`);
    expect(appearance.handle("POST", { theme: "system" })).toMatchObject({ status: 200, body: { theme: "system" } });
    expect(readFileSync(config, "utf8")).toBe("TIDEGAP_DEFAULT_REGION=PL\n");
    expect(changes).toEqual(["dark", "light", "system"]);
  });

  it("a theme save keeps the config file's form: no final newline added, CRLF and mixed endings kept line by line", () => {
    mkdirSync(join(dir, ".tidegap"));
    writeFileSync(config, "# mine\r\nTIDEGAP_DEFAULT_REGION=PL\nTIDEGAP_NOTICE_LANGUAGE=de");
    appearance.handle("POST", { theme: "dark" });
    expect(readFileSync(config, "utf8")).toBe(`# mine\r\nTIDEGAP_DEFAULT_REGION=PL\nTIDEGAP_NOTICE_LANGUAGE=de\n${THEME_SETTING_KEY}=dark`);
    appearance.handle("POST", { theme: "system" });
    expect(readFileSync(config, "utf8")).toBe("# mine\r\nTIDEGAP_DEFAULT_REGION=PL\nTIDEGAP_NOTICE_LANGUAGE=de");
  });

  it("a write of the stored value sends no change", () => {
    appearance.handle("POST", { theme: "dark" });
    appearance.handle("POST", { theme: "dark" });
    expect(changes).toEqual(["dark"]);
  });

  it("an unknown value, another key or a missing one: 400 with the server's sentence; nothing stored", () => {
    for (const body of [{ theme: "blue" }, { theme: "Dark " }, {}, { theme: "dark", extra: 1 }, { theme: 1 }]) {
      expect(appearance.handle("POST", body)).toEqual({ status: 400, body: { error: 'The theme must be "system", "light" or "dark".', code: "invalid" } });
    }
    expect(changes).toEqual([]);
    expect(readTheme(config)).toBe("system");
  });

  it("a hand-edited value in another case is read; an unknown one reads System", () => {
    mkdirSync(join(dir, ".tidegap"));
    writeFileSync(config, `${THEME_SETTING_KEY}=Dark\n`);
    expect(readTheme(config)).toBe("dark");
    writeFileSync(config, `${THEME_SETTING_KEY}=sepia\n`);
    expect(readTheme(config)).toBe("system");
  });

  it("at most 30 writes a minute; other methods 405", () => {
    for (let i = 0; i < THEME_WRITES_PER_MINUTE; i++) expect(appearance.handle("POST", { theme: i % 2 ? "dark" : "light" }, 1_000).status).toBe(200);
    expect(appearance.handle("POST", { theme: "dark" }, 1_000)).toMatchObject({ status: 429, body: { code: "rate_limited" } });
    expect(appearance.handle("PUT", {}).status).toBe(405);
  });

  it("a config file linked into a folder macOS guards answers 409 and is never opened", () => {
    const home = join(dir, "home");
    mkdirSync(join(home, "Documents"), { recursive: true });
    mkdirSync(join(home, ".tidegap"));
    const linked = join(home, ".tidegap", "config");
    symlinkSync(join(home, "Documents", "config"), linked);
    const guarded = new Appearance({ configPath: linked, guard: { home, platform: "darwin" } });
    for (const [method, body] of [["GET", {}], ["POST", { theme: "dark" }]] as const) {
      const res = guarded.handle(method, body);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: "guarded_folder" });
    }
    expect(readTheme(linked, { home, platform: "darwin" })).toBe("system");
  });

  it("while a stream watches, a theme the CLI or an edit writes is announced once; a write and its file change are one event", async () => {
    mkdirSync(join(dir, ".tidegap"));
    writeFileSync(config, "TIDEGAP_DEFAULT_REGION=PL\n");
    const watched = new Appearance({ configPath: config, onChange: (t) => changes.push(t), checkMs: 10 });
    const first = watched.watch();
    const second = watched.watch();
    // fs.watchFile takes its first look at the file asynchronously; a write before it is the baseline.
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(config, `TIDEGAP_DEFAULT_REGION=PL\n${THEME_SETTING_KEY}=dark\n`);
    await vi.waitFor(() => expect(changes).toEqual(["dark"]), { timeout: 5000 });
    expect(watched.handle("POST", { theme: "light" }).status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(changes).toEqual(["dark", "light"]);
    // A line that is not the theme changes nothing.
    writeFileSync(config, `TIDEGAP_DEFAULT_REGION=FR\n${THEME_SETTING_KEY}=light\n`);
    await new Promise((r) => setTimeout(r, 60));
    expect(changes).toEqual(["dark", "light"]);
    first();
    first();
    writeFileSync(config, "TIDEGAP_DEFAULT_REGION=FR\n");
    await vi.waitFor(() => expect(changes).toEqual(["dark", "light", "system"]), { timeout: 5000 });
    second();
    writeFileSync(config, `${THEME_SETTING_KEY}=dark\n`);
    await new Promise((r) => setTimeout(r, 60));
    expect(changes).toEqual(["dark", "light", "system"]);
  });

  it("a stream that ends after the server stopped the check never stops the next stream's check", async () => {
    mkdirSync(join(dir, ".tidegap"));
    writeFileSync(config, "TIDEGAP_DEFAULT_REGION=PL\n");
    const watched = new Appearance({ configPath: config, onChange: (t) => changes.push(t), checkMs: 10 });
    const old = watched.watch();
    watched.stop();
    old();
    const end = watched.watch();
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(config, `${THEME_SETTING_KEY}=dark\n`);
    await vi.waitFor(() => expect(changes).toEqual(["dark"]), { timeout: 5000 });
    end();
  });

  it("a config file in a folder macOS guards is never watched", async () => {
    const home = join(dir, "home");
    mkdirSync(join(home, "Documents"), { recursive: true });
    const inside = join(home, "Documents", "config");
    const guarded = new Appearance({ configPath: inside, guard: { home, platform: "darwin" }, onChange: (t) => changes.push(t), checkMs: 10 });
    const end = guarded.watch();
    writeFileSync(inside, `${THEME_SETTING_KEY}=dark\n`);
    await new Promise((r) => setTimeout(r, 60));
    expect(changes).toEqual([]);
    end();
  });

  it("the route reads a JSON body", () => {
    expect(postBodyKind("/api/settings/appearance")).toBe("json");
  });
});

interface Raw {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function raw(port: number, path: string, headers: Record<string, string> = {}): Promise<Raw> {
  return new Promise((ok, fail) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end();
  });
}

describe("the theme through the server", () => {
  let dir: string;
  let ui: UiServer;
  let ext: string;
  let mac: string;

  async function start(next: boolean): Promise<void> {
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
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-appearance-srv-"));
    mkdirSync(join(dir, "ui", "next"), { recursive: true });
    writeFileSync(join(dir, "ui", "index.html"), '<!doctype html><html lang="en"><title>old</title>');
    writeFileSync(join(dir, "ui", "next", "index.html"), '<!doctype html>\n<html lang="en" data-theme="system">\n<title>next</title>');
    const registry = new ClientRegistry(dir);
    ext = registry.add({ name: "Chrome", kind: "extension" }).token;
    mac = registry.add({ name: "Mac", kind: "macos" }).token;
  });
  afterEach(async () => {
    await ui?.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (method: string, token: string, body?: unknown, origin?: string) =>
    fetch(`${ui.url}api/settings/appearance`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(origin ? { origin } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  it("a stored Dark is in the first bytes of the new page, plain and gzip; each change shows on the next open", async () => {
    await start(true);
    const page = async (gzip: boolean) => {
      const r = await raw(ui.port, "/", gzip ? { "accept-encoding": "gzip" } : {});
      return (gzip ? gunzipSync(r.body) : r.body).toString("utf8");
    };
    expect(await page(false)).toContain('<html lang="en" data-theme="system">');
    expect((await call("POST", TOKEN, { theme: "dark" })).status).toBe(200);
    for (const gzip of [false, true]) expect((await page(gzip)).split("\n")[1]).toBe('<html lang="en" data-theme="dark">');
    expect((await call("POST", mac, { theme: "light" })).status).toBe(200);
    expect(await page(true)).toContain('data-theme="light"');
    expect(await (await call("GET", mac)).json()).toMatchObject({ theme: "light" });
  });

  it("the old page is served as it is, whatever is stored", async () => {
    writeFileSync(join(dir, "config"), `${THEME_SETTING_KEY}=dark\n`);
    await start(false);
    expect((await raw(ui.port, "/")).body.toString("utf8")).toBe('<!doctype html><html lang="en"><title>old</title>');
  });

  it("an extension token gets 403 and stores nothing", async () => {
    await start(true);
    expect((await call("POST", ext, { theme: "dark" }, "chrome-extension://abcdefghijklmnop")).status).toBe(403);
    expect((await call("GET", ext)).status).toBe(403);
    expect((await call("POST", mac, { theme: "dark" }, "chrome-extension://abcdefghijklmnop")).status).toBe(403);
    expect(readTheme(join(dir, "config"))).toBe("system");
  });

  it("a change reaches an open event stream as an appearance event; a ledger commit sends none", async () => {
    await start(true);
    const ac = new AbortController();
    const res = await fetch(`${ui.url}api/events`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    let text = "";
    const until = async (re: RegExp) => {
      while (!re.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await until(/event: hello/);
    expect((await call("POST", TOKEN, { theme: "dark" })).status).toBe(200);
    await until(/event: appearance/);
    expect(text).toContain('event: appearance\ndata: {"theme":"dark"}\n\n');
    // A ledger write by the server: a tasks event, and no second appearance event.
    await fetch(`${ui.url}api/tasks`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ title: "t", prompt: "p", deadline: new Date(Date.now() + 86_400_000).toISOString() }) });
    await until(/event: tasks/);
    expect(text.match(/event: appearance/g)).toHaveLength(1);
    ac.abort();
  });

  it("a theme written into the config file by hand or by the CLI reaches an open stream", async () => {
    await start(true);
    const ac = new AbortController();
    const res = await fetch(`${ui.url}api/events`, { headers: { authorization: `Bearer ${mac}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    let text = "";
    const until = async (re: RegExp) => {
      while (!re.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await until(/event: hello/);
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(join(dir, "config"), `${THEME_SETTING_KEY}=light\n`);
    await until(/event: appearance/);
    expect(text).toContain('event: appearance\ndata: {"theme":"light"}\n\n');
    ac.abort();
  });
});
