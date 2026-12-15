/**
 * The page's static files (perf wave 2, U13): read once when the server
 * starts, sent gzip-compressed to a client that accepts it. Without gzip the
 * response is the 0.30.0 one, header for header: no `ETag`, no
 * `Last-Modified`, `cache-control: no-store` (so no client keeps a copy and
 * no 304 is ever sent), `Range` and conditional headers ignored. A file
 * replaced under a running server (a CLI update) does not reach that server's
 * pages; the next server process serves it.
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { mockGridFeed } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { acceptsGzip, defaultAssetDir, startUiServer, STATIC_FILES, type UiServer } from "../src/ui/server.js";

/** The 0.30.0 headers of a static answer, `date` left out. */
const BASE_HEADERS = {
  "content-security-policy": "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  connection: "keep-alive",
  "keep-alive": "timeout=5",
};

interface Raw {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

function raw(port: number, method: string, path: string, headers: Record<string, string> = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const h = Object.fromEntries(Object.entries(res.headers).filter(([k]) => k !== "date")) as Record<string, string>;
        resolve({ status: res.statusCode!, headers: h, body: Buffer.concat(chunks) });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

let dir: string;
let assets: string;
let servers: UiServer[];

async function serve(): Promise<UiServer> {
  const ui = await startUiServer({ token: "static-token-0123456789", dbPath: join(dir, "queue.db"), stateDir: dir, assetDir: assets, feed: mockGridFeed(), defaultRegion: "FR", quota: () => ({}), daemonStatus: () => "unknown" });
  servers.push(ui);
  return ui;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tidegap-ui-static-"));
  assets = join(dir, "ui");
  cpSync(defaultAssetDir(), assets, { recursive: true });
  servers = [];
});
afterEach(async () => {
  for (const ui of servers) await ui.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("static files", () => {
  it("every file: raw bytes and the 0.30.0 headers without gzip; the same bytes gzip-compressed with it", async () => {
    const ui = await serve();
    let rawBytes = 0;
    let sent = 0;
    for (const [path, { file, type }] of Object.entries(STATIC_FILES)) {
      const bytes = readFileSync(join(assets, file));
      const plain = await raw(ui.port, "GET", path);
      expect([path, plain.status]).toEqual([path, 200]);
      expect(plain.body.equals(bytes), path).toBe(true);
      expect(plain.headers, path).toEqual({ ...BASE_HEADERS, "content-type": type, "transfer-encoding": "chunked" });

      const gz = await raw(ui.port, "GET", path, { "accept-encoding": "gzip, deflate, br" });
      if (type.startsWith("text/")) {
        expect(gz.headers, path).toEqual({ ...BASE_HEADERS, "content-type": type, "content-encoding": "gzip", vary: "accept-encoding", "transfer-encoding": "chunked" });
        expect(gunzipSync(gz.body).equals(bytes), path).toBe(true);
      } else {
        // An image is already compressed: sent as it is.
        expect(gz.headers, path).toEqual(plain.headers);
        expect(gz.body.equals(bytes), path).toBe(true);
      }
      rawBytes += bytes.length;
      sent += gz.body.length;
    }
    // A page open is under a third of its raw size.
    expect(sent).toBeLessThan(rawBytes / 3);
  });

  it("HEAD: the GET headers, no body; Range and conditional requests: the full 200, as before", async () => {
    const ui = await serve();
    const bytes = readFileSync(join(assets, "app.js"));
    for (const enc of [{}, { "accept-encoding": "gzip" }] as Record<string, string>[]) {
      const get = await raw(ui.port, "GET", "/app.js", enc);
      const head = await raw(ui.port, "HEAD", "/app.js", enc);
      expect(head.status).toBe(200);
      expect(head.body.length).toBe(0);
      const { "transfer-encoding": _t, ...getHeaders } = get.headers;
      expect(head.headers).toEqual(getHeaders);
    }
    for (const h of [{ range: "bytes=0-9" }, { "if-none-match": "*" }, { "if-modified-since": "Wed, 21 Oct 2099 07:28:00 GMT" }, { "if-range": "x", range: "bytes=5-" }] as Record<string, string>[]) {
      const res = await raw(ui.port, "GET", "/app.js", h);
      expect([JSON.stringify(h), res.status]).toEqual([JSON.stringify(h), 200]);
      expect(res.body.equals(bytes)).toBe(true);
      expect(res.headers.etag).toBeUndefined();
      expect(res.headers["last-modified"]).toBeUndefined();
      expect(res.headers["content-range"]).toBeUndefined();
    }
  });

  it("405, 404 and the refused origins are unchanged", async () => {
    const ui = await serve();
    const post = await raw(ui.port, "POST", "/shell.css");
    expect([post.status, post.body.toString(), post.headers["content-type"]]).toEqual([405, "method not allowed", "text/plain; charset=utf-8"]);
    const missing = await raw(ui.port, "GET", "/nope.js", { "accept-encoding": "gzip" });
    expect([missing.status, missing.body.toString(), missing.headers["content-encoding"]]).toEqual([404, "not found", undefined]);
    const ext = await raw(ui.port, "GET", "/", { origin: "chrome-extension://abcdefghijklmnop", "accept-encoding": "gzip" });
    expect([ext.status, ext.headers["content-encoding"]]).toEqual([403, undefined]);
    for (const r of [post, missing, ext]) expect(r.headers["cache-control"]).toBe("no-store");
  });

  it("a file replaced under a running server: its pages keep the set it started with; the next server serves the new one", async () => {
    const ui = await serve();
    const before = readFileSync(join(assets, "app.js"));
    writeFileSync(join(assets, "app.js"), "// a newer CLI\n");
    unlinkSync(join(assets, "api.js"));
    expect((await raw(ui.port, "GET", "/app.js")).body.equals(before)).toBe(true);
    expect(gunzipSync((await raw(ui.port, "GET", "/app.js", { "accept-encoding": "gzip" })).body).equals(before)).toBe(true);
    expect((await raw(ui.port, "GET", "/api.js")).status).toBe(200);
    const next = await serve();
    expect((await raw(next.port, "GET", "/app.js")).body.toString()).toBe("// a newer CLI\n");
    expect((await raw(next.port, "GET", "/api.js")).status).toBe(404);
  });

  it("a file missing at start answers 404 until it exists, then is served", async () => {
    unlinkSync(join(assets, "qr.js"));
    const ui = await serve();
    expect((await raw(ui.port, "GET", "/qr.js")).status).toBe(404);
    writeFileSync(join(assets, "qr.js"), "export const qr = 1;\n");
    const res = await raw(ui.port, "GET", "/qr.js", { "accept-encoding": "gzip" });
    expect(gunzipSync(res.body).toString()).toBe("export const qr = 1;\n");
  });

  it("Accept-Encoding: gzip only with a non-zero q", () => {
    expect([undefined, "", "identity", "deflate, br", "gzip;q=0", "gzip; q=0.000", "x-gzip", "*"].map(acceptsGzip)).toEqual([false, false, false, false, false, false, false, false]);
    expect(["gzip", "GZIP", "br, gzip", "gzip;q=0.5", "deflate;q=1, gzip ; q=0.1"].map(acceptsGzip)).toEqual([true, true, true, true, true]);
  });
});
