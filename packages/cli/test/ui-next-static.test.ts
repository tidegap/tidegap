/**
 * The start switch of the new page: a server started with `TIDEGAP_UI_NEXT=1`
 * serves `ui/next` from its own fixed map; without it nothing of `ui/next` is
 * reachable and the old page answers as before. `ui/next` is not packed.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { mockGridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultAssetDir, startUiServer, STATIC_FILES, UI_NEXT_STATIC_FILES, type UiServer } from "../src/ui/server.js";

const TOKEN = "next-static-token-0123456789";
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const assets = defaultAssetDir();
const nextDir = join(assets, "next");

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

async function serve(next: boolean): Promise<UiServer> {
  if (next) vi.stubEnv("TIDEGAP_UI_NEXT", "1");
  else vi.stubEnv("TIDEGAP_UI_NEXT", "");
  const ui = await startUiServer({ token: TOKEN, dbPath: join(dir, "queue.db"), stateDir: dir, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown" });
  servers.push(ui);
  return ui;
}

/** Paths that escape a map by dot segments, raw or percent-encoded, or name `ui/next` directly. */
const ESCAPES = ["/next/../ui/app.js", "/next/%2e%2e/ui/app.js", "/%2e%2e/ui/next/boot.js", "/next/boot.js", "/next/index.html", "/ui/next/boot.js", "/next/", "/next", "/index.html", "/next%2fboot.js", "/next%5cboot.js", "/Next/boot.js", "/next//boot.js", "/./next/boot.js"];
/** Other spellings of a file only the new page has: case, a trailing dot, an encoded letter, a query. */
const SPELLINGS = ["/BOOT.JS", "/Boot.js", "/boot.js.", "/%62oot.js", "/boot.js?v=1", "/boot.js%00", "/components.css?x"];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-ui-next-"));
  servers = [];
});
afterEach(async () => {
  for (const ui of servers) await ui.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("the new page's file set", () => {
  it("the map lists exactly the files in ui/next, and index.html links every one of them", () => {
    const mapped = Object.values(UI_NEXT_STATIC_FILES).map((a) => a.file.replace(/^next\//, ""));
    expect([...mapped].sort()).toEqual(readdirSync(nextDir).sort());
    const html = readFileSync(join(nextDir, "index.html"), "utf8");
    const linked = [...html.matchAll(/(?:href|src)="\/([^"]+)"/g)].map((m) => m[1]);
    expect([...linked].sort()).toEqual(Object.keys(UI_NEXT_STATIC_FILES).filter((p) => p !== "/").map((p) => p.slice(1)).sort());
  });

  it("every module is a stub that draws from the word list, or built and loaded by a test of its own", () => {
    // PR1's own modules. Every other module starts as the stub; the screen PR that builds it replaces
    // the stub and adds its test (packages/cli/test/ui-next-*.test.ts), which imports `ui/next/<file>`.
    // Nothing here is edited per screen.
    const own = new Set(["boot.js", "boot-words.js", "app.js", "qr.js"]);
    const testDir = dirname(fileURLToPath(import.meta.url));
    const tests = readdirSync(testDir)
      .filter((x) => /^ui-next-.+\.test\.ts$/.test(x) && x !== "ui-next-static.test.ts")
      .map((x) => readFileSync(join(testDir, x), "utf8"))
      .join("\n");
    for (const f of readdirSync(nextDir).filter((x) => x.endsWith(".js") && !own.has(x))) {
      const src = readFileSync(join(nextDir, f), "utf8").replace(/^\/\/.*$/gm, "");
      // A stub: render(root, words) and, as string literals, the class name and the tag only.
      const literals = [...src.matchAll(/"([^"]*)"/g)].map((m) => m[1]).sort();
      const stub = /export function render\(root, words\)/.test(src) && JSON.stringify(literals) === JSON.stringify(["not-built", "p"]);
      if (stub) continue;
      expect([f, "built, so loaded by a ui-next test", tests.includes(`ui/next/${f}`)]).toEqual([f, "built, so loaded by a ui-next test", true]);
      expect([f, src.includes("not-built")]).toEqual([f, false]);
    }
  });

  it("no module of the new page loads anything remote, writes HTML from data or keeps the token in storage", () => {
    for (const f of readdirSync(nextDir).filter((x) => x.endsWith(".js"))) {
      const js = readFileSync(join(nextDir, f), "utf8").replaceAll("https://www.nayuki.io/page/qr-code-generator-library", "").replaceAll("http://www.w3.org/2000/svg", ""); // a credit and the SVG namespace name, nothing loaded
      expect([f, js.match(/https?:\/\/\S*/g) ?? []]).toEqual([f, []]);
      expect([f, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setAttribute\(["']style/.test(js)]).toEqual([f, false]);
      expect([f, /localStorage|sessionStorage|document\.cookie|indexedDB/.test(js)]).toEqual([f, false]);
    }
    const html = readFileSync(join(nextDir, "index.html"), "utf8");
    // The CSP allows no inline script or style.
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)|<style|\sstyle=|\son[a-z]+=/i);
  });

  it("qr.js is today's encoder, unchanged", () => {
    expect(readFileSync(join(nextDir, "qr.js")).equals(readFileSync(join(assets, "qr.js")))).toBe(true);
  });
});

describe("the start switch", () => {
  it("off: every old path answers its file; no ui/next file is reachable", async () => {
    const ui = await serve(false);
    for (const [path, { file }] of Object.entries(STATIC_FILES)) {
      const res = await raw(ui.port, path);
      expect([path, res.status]).toEqual([path, 200]);
      expect(res.body.equals(readFileSync(join(assets, file))), path).toBe(true);
    }
    const nextBodies = readdirSync(nextDir).map((f) => readFileSync(join(nextDir, f)));
    const nextOnly = Object.keys(UI_NEXT_STATIC_FILES).filter((p) => !Object.hasOwn(STATIC_FILES, p));
    expect(nextOnly.length).toBeGreaterThan(20);
    for (const path of [...nextOnly, ...ESCAPES, ...SPELLINGS]) {
      for (const method of ["GET", "HEAD"]) {
        const res = await raw(ui.port, path, { "accept-encoding": "gzip" }, method);
        expect([method, path, res.status]).toEqual([method, path, 404]);
      }
    }
    // A path both pages share (`/`, `/app.js`) answers the old page's file (`qr.js` is the same file in both).
    for (const path of Object.keys(STATIC_FILES).filter((p) => Object.hasOwn(UI_NEXT_STATIC_FILES, p) && p !== "/qr.js")) {
      const body = (await raw(ui.port, path)).body;
      expect([path, nextBodies.some((b) => b.equals(body))]).toEqual([path, false]);
    }
  });

  it("on: every new file answers with the same headers and gzip as the old page; no other path does", async () => {
    const ui = await serve(true);
    for (const [path, { file, type }] of Object.entries(UI_NEXT_STATIC_FILES)) {
      const bytes = readFileSync(join(assets, file));
      const plain = await raw(ui.port, path);
      expect([path, plain.status, plain.headers["content-type"]]).toEqual([path, 200, type]);
      expect(plain.body.equals(bytes), path).toBe(true);
      expect(plain.headers["cache-control"]).toBe("no-store");
      expect(plain.headers["content-security-policy"]).toMatch(/^default-src 'self'; /);
      const gz = await raw(ui.port, path, { "accept-encoding": "gzip" });
      expect([path, gz.headers["content-encoding"]]).toEqual([path, "gzip"]);
      expect(gunzipSync(gz.body).equals(bytes), path).toBe(true);
      expect(bytes.includes(TOKEN)).toBe(false);
    }
    const oldOnly = Object.keys(STATIC_FILES).filter((p) => !Object.hasOwn(UI_NEXT_STATIC_FILES, p));
    expect(oldOnly).toContain("/app.css");
    for (const path of [...oldOnly, ...ESCAPES]) {
      const res = await raw(ui.port, path);
      expect([path, res.status]).toEqual([path, 404]);
    }
  });

  it("is read once, when the server starts", async () => {
    const ui = await serve(false);
    vi.stubEnv("TIDEGAP_UI_NEXT", "1");
    expect((await raw(ui.port, "/boot.js")).status).toBe(404);
    expect((await raw(ui.port, "/app.css")).status).toBe(200);
  });

  it("only the value 1 turns it on", async () => {
    for (const value of ["true", "0", "yes", " 1"]) {
      vi.stubEnv("TIDEGAP_UI_NEXT", value);
      const ui = await startUiServer({ token: TOKEN, dbPath: join(dir, "queue.db"), stateDir: dir, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown" });
      servers.push(ui);
      expect([value, (await raw(ui.port, "/boot.js")).status]).toEqual([value, 404]);
    }
  });
});

describe("the package", () => {
  it("pnpm pack and npm pack list no ui/next file, and still list the old page", () => {
    const out = mkdtempSync(join(tmpdir(), "tidegap-pack-next-"));
    try {
      const r = spawnSync("pnpm", ["pack", "--pack-destination", out], { cwd: cliRoot, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const tgz = join(out, readdirSync(out).find((f) => f.endsWith(".tgz"))!);
      const pnpmList = spawnSync("tar", ["-tzf", tgz], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map((f) => f.replace(/^package\//, ""));
      const npm = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: cliRoot, encoding: "utf8", maxBuffer: 64 << 20 });
      expect(npm.status, npm.stderr).toBe(0);
      const npmList = (JSON.parse(npm.stdout) as { files: { path: string }[] }[])[0]!.files.map((f) => f.path);
      for (const list of [pnpmList, npmList]) {
        expect(list.filter((f) => f.startsWith("ui/next"))).toEqual([]);
        expect(Object.values(STATIC_FILES).map((a) => `ui/${a.file}`).filter((f) => !list.includes(f))).toEqual([]);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);
});
