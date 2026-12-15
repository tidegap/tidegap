/**
 * The page's static files: one fixed map serves `ui/` (the redesign, since
 * the flip); the old page's files and the old `ui/next` folder answer 404,
 * and the package holds the page and nothing of the old one.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { mockGridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { defaultAssetDir, startUiServer, STATIC_FILES, type UiServer } from "../src/ui/server.js";

const TOKEN = "page-static-token-0123456789";
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const assets = defaultAssetDir();
/** The old page's own files (0.32.0), gone with the flip. */
const OLD_PAGE = ["app.css", "dnd.js", "views.js", "dialog.js", "detail.js", "toast.js", "dom.js", "clients.js", "usage.js", "dispatcher.js", "integrations.js", "channel-card.js", "region-card.js", "limits-card.js", "copy.js"];

interface Raw {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function raw(port: number, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Raw> {
  return new Promise((ok, fail) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end();
  });
}

let dir: string;
let servers: UiServer[];

async function serve(): Promise<UiServer> {
  const ui = await startUiServer({ token: TOKEN, dbPath: join(dir, "queue.db"), stateDir: dir, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown" });
  servers.push(ui);
  return ui;
}

/** Paths that escape the map by dot segments, raw or percent-encoded, or name the old `ui/next` folder. */
const ESCAPES = ["/next/../ui/app.js", "/next/%2e%2e/ui/app.js", "/%2e%2e/ui/boot.js", "/next/boot.js", "/next/index.html", "/ui/boot.js", "/next/", "/next", "/index.html", "/next%2fboot.js", "/next%5cboot.js", "/Next/boot.js", "/next//boot.js", "/./next/boot.js"];
/** Other spellings of a page file: case, a trailing dot, an encoded letter, a NUL. */
const SPELLINGS = ["/BOOT.JS", "/Boot.js", "/boot.js.", "/%62oot.js", "/boot.js%00", "/components.css%20"];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-ui-page-"));
  servers = [];
});
afterEach(async () => {
  for (const ui of servers) await ui.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the page's file set", () => {
  it("the map lists exactly the files in ui/, and index.html links every one of them but the avatar", () => {
    const mapped = Object.values(STATIC_FILES).map((a) => a.file);
    expect([...mapped].sort()).toEqual(readdirSync(assets).sort());
    const html = readFileSync(join(assets, "index.html"), "utf8");
    const linked = [...html.matchAll(/(?:href|src)="\/([^"]+)"/g)].map((m) => m[1]);
    // The avatar is a link of Settings › Notifications › Telegram, from the server's answer.
    expect([...linked].sort()).toEqual(Object.keys(STATIC_FILES).filter((p) => p !== "/" && p !== "/tidegap-avatar.png").map((p) => p.slice(1)).sort());
  });

  it("every module is loaded by a test of its own", () => {
    const own = new Set(["boot.js", "boot-words.js", "app.js", "qr.js"]);
    const testDir = dirname(fileURLToPath(import.meta.url));
    const tests = readdirSync(testDir)
      .filter((x) => /^ui-.+\.test\.ts$/.test(x) && x !== "ui-page-static.test.ts")
      .map((x) => readFileSync(join(testDir, x), "utf8"))
      .join("\n");
    for (const f of readdirSync(assets).filter((x) => x.endsWith(".js") && !own.has(x))) {
      const src = readFileSync(join(assets, f), "utf8");
      expect([f, "loaded by a ui test", tests.includes(`ui/${f}`)]).toEqual([f, "loaded by a ui test", true]);
      expect([f, src.includes("not-built")]).toEqual([f, false]);
    }
  });

  it("no module of the page loads anything remote, writes HTML from data or keeps the token in storage", () => {
    for (const f of readdirSync(assets).filter((x) => x.endsWith(".js"))) {
      const js = readFileSync(join(assets, f), "utf8").replaceAll("https://www.nayuki.io/page/qr-code-generator-library", "").replaceAll("http://www.w3.org/2000/svg", ""); // a credit and the SVG namespace name, nothing loaded
      expect([f, js.match(/https?:\/\/\S*/g) ?? []]).toEqual([f, []]);
      expect([f, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setAttribute\(["']style/.test(js)]).toEqual([f, false]);
      expect([f, /localStorage|sessionStorage|document\.cookie|indexedDB/.test(js)]).toEqual([f, false]);
    }
    const html = readFileSync(join(assets, "index.html"), "utf8");
    // The CSP allows no inline script or style.
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)|<style|\sstyle=|\son[a-z]+=/i);
  });
});

describe("the static map", () => {
  it("every file answers with its type, the security headers and gzip", async () => {
    const ui = await serve();
    for (const [path, { file, type }] of Object.entries(STATIC_FILES)) {
      const bytes = readFileSync(join(assets, file));
      const plain = await raw(ui.port, path);
      expect([path, plain.status, plain.headers["content-type"]]).toEqual([path, 200, type]);
      // `/` carries the stored theme on its <html> tag; every other file is its bytes.
      if (path !== "/") expect(plain.body.equals(bytes), path).toBe(true);
      expect(plain.headers["cache-control"]).toBe("no-store");
      expect(plain.headers["content-security-policy"]).toMatch(/^default-src 'self'; /);
      // Text is sent gzip when asked; the PNG is already compressed.
      const gz = await raw(ui.port, path, { "accept-encoding": "gzip" });
      if (path.endsWith(".png")) expect([path, gz.headers["content-encoding"]]).toEqual([path, undefined]);
      else {
        expect([path, gz.headers["content-encoding"]]).toEqual([path, "gzip"]);
        expect(gunzipSync(gz.body).equals(plain.body), path).toBe(true);
      }
      expect(bytes.includes(TOKEN)).toBe(false);
    }
  });

  it("the old page's paths, the old ui/next paths and other spellings answer 404", async () => {
    const ui = await serve();
    for (const path of [...OLD_PAGE.map((f) => `/${f}`), ...ESCAPES, ...SPELLINGS]) {
      for (const method of ["GET", "HEAD"]) {
        const res = await raw(ui.port, path, { "accept-encoding": "gzip" }, method);
        expect([method, path, res.status]).toEqual([method, path, 404]);
      }
    }
  });
});

describe("the package", () => {
  it("pnpm pack and npm pack list every page file, nothing of the old page and no ui/next", () => {
    const out = mkdtempSync(join(tmpdir(), "tidegap-pack-page-"));
    try {
      const r = spawnSync("pnpm", ["pack", "--pack-destination", out], { cwd: cliRoot, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const tgz = join(out, readdirSync(out).find((f) => f.endsWith(".tgz"))!);
      const pnpmList = spawnSync("tar", ["-tzf", tgz], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map((f) => f.replace(/^package\//, ""));
      const npm = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: cliRoot, encoding: "utf8", maxBuffer: 64 << 20 });
      expect(npm.status, npm.stderr).toBe(0);
      const npmList = (JSON.parse(npm.stdout) as { files: { path: string }[] }[])[0]!.files.map((f) => f.path);
      for (const list of [pnpmList, npmList]) {
        expect(list.filter((f) => f.startsWith("ui/next") || OLD_PAGE.some((o) => f === `ui/${o}`))).toEqual([]);
        expect(Object.values(STATIC_FILES).map((a) => `ui/${a.file}`).filter((f) => !list.includes(f))).toEqual([]);
        expect(list.filter((f) => f.startsWith("ui/")).sort()).toEqual(Object.values(STATIC_FILES).map((a) => `ui/${a.file}`).sort());
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);
});
