/**
 * The update check: the registry request, its cache write, the stale gate
 * that loads no network code on a fresh cache, the off switches, the lock,
 * and the two callers (the tick after its work, the page server beside its
 * start). Every `fetch` is a fake; no test reaches the network.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runTick } from "../src/commands/tick.js";
import { uiAction } from "../src/entries/ui-server.js";
import { checkForUpdateWhenStale, readUpdateCache, writeUpdateCache, type UpdateCache } from "../src/update/cache.js";
import { askRegistry, latestUrl, MAX_ANSWER_BYTES, PUBLIC_REGISTRY, type RegistryFetch } from "../src/update/check.js";
import * as checkModule from "../src/update/check.js";

const H = 3_600_000;
const NOW = new Date("2026-12-24T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const now = () => NOW;

let dir: string;
let cachePath: string;
let envFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(process.env.TIDEGAP_TEST_TMP_ROOT || tmpdir(), "update-check-"));
  cachePath = join(dir, ".tidegap", "update-check.json");
  envFile = join(dir, "env");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** A fake registry: answers `body` as JSON with `status`, records each call. */
function registry(body: unknown = { name: "@tidegap/cli", version: "1.3.0" }, status = 200): RegistryFetch & { calls: Call[] } {
  const calls: Call[] = [];
  const f: RegistryFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return new Response(JSON.stringify(body), { status });
  };
  return Object.assign(f, { calls });
}

/** A fetch that never settles and ignores the abort signal. */
function neverFetch(): RegistryFetch & { calls: number } {
  const f = (() => {
    f.calls++;
    return new Promise(() => {});
  }) as unknown as RegistryFetch & { calls: number };
  f.calls = 0;
  return f;
}

const seed = (c: Partial<UpdateCache>) => {
  mkdirSync(join(dir, ".tidegap"), { recursive: true });
  writeUpdateCache(cachePath, { checked_at: null, latest: null, error_at: null, error: null, ...c });
};

const on = { env: {}, envFile: null } as const;

describe("the stale gate (KTD3)", () => {
  it("fresh cache: no fetch and no module load", async () => {
    seed({ checked_at: ago(H), latest: "1.2.3" });
    const load = vi.fn(async () => checkModule);
    const fetch = registry();
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch, now }, load)).toBe("fresh");
    expect(load).not.toHaveBeenCalled();
    expect(fetch.calls).toHaveLength(0);
  });

  it("force (tidegap update --check): a fresh cache still asks; the off switch still holds", async () => {
    seed({ checked_at: ago(H), latest: "1.2.3" });
    const fetch = registry();
    expect(await checkForUpdateWhenStale({ ...on, force: true, cachePath, fetch, now })).toBe("checked");
    expect(fetch.calls).toHaveLength(1);
    expect(await checkForUpdateWhenStale({ env: { TIDEGAP_UPDATE_CHECK: "off" }, envFile: null, force: true, cachePath, fetch, now })).toBe("off");
    expect(fetch.calls).toHaveLength(1);
  });

  it("stale cache: one fetch, the asker module loaded once", async () => {
    seed({ checked_at: ago(25 * H), latest: "1.2.3" });
    const load = vi.fn(async () => checkModule);
    const fetch = registry();
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch, now }, load)).toBe("checked");
    expect(load).toHaveBeenCalledTimes(1);
    expect(fetch.calls).toHaveLength(1);
    expect(readUpdateCache(cachePath)).toEqual({ checked_at: NOW.toISOString(), latest: "1.3.0", error_at: null, error: null });
  });

  it("no cache at all is stale; a second call the same day is fresh", async () => {
    const fetch = registry();
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch, now })).toBe("checked");
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch, now })).toBe("fresh");
    expect(fetch.calls).toHaveLength(1);
  });

  it("off in the environment or the env file loads no module, takes no lock and writes no cache", async () => {
    writeFileSync(envFile, "TIDEGAP_UPDATE_CHECK=off\n");
    for (const opts of [
      { env: { TIDEGAP_UPDATE_CHECK: "off" }, envFile: null },
      { env: {}, envFile },
    ]) {
      const load = vi.fn(async () => checkModule);
      expect(await checkForUpdateWhenStale({ ...opts, cachePath, now }, load)).toBe("off");
      expect(load).not.toHaveBeenCalled();
    }
    expect(existsSync(join(dir, ".tidegap"))).toBe(false);
  });

  it("network down, a tick every minute for 13 hours: one request per 6 hours", async () => {
    let calls = 0;
    const offline = (async () => {
      calls++;
      throw new TypeError("fetch failed");
    }) as RegistryFetch;
    for (let minute = 0; minute < 13 * 60; minute++) {
      const at = new Date(NOW.getTime() + minute * 60_000);
      await checkForUpdateWhenStale({ ...on, cachePath, fetch: offline, now: () => at });
    }
    expect(calls).toBe(3); // minute 0, 6 h, 12 h
  });

  it("a clock set back (checked_at in the future): one request, then fresh", async () => {
    seed({ checked_at: new Date(NOW.getTime() + 48 * H).toISOString(), latest: "1.2.3" });
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as RegistryFetch;
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch: offline, now })).toBe("failed");
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch: offline, now: () => new Date(NOW.getTime() + 60_000) })).toBe("fresh");
  });

  it.skipIf(process.getuid?.() === 0)("a read-only Tidegap home: no request, no throw", async () => {
    mkdirSync(join(dir, ".tidegap"));
    chmodSync(join(dir, ".tidegap"), 0o500);
    try {
      const fetch = registry();
      expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch, now })).toBe("failed");
      expect(fetch.calls).toHaveLength(0);
    } finally {
      chmodSync(join(dir, ".tidegap"), 0o700);
    }
  });
});

describe("the request (KTD2)", () => {
  it("asks the public registry for the CLI's latest with no header and no identifier", async () => {
    const fetch = registry();
    await checkForUpdateWhenStale({ ...on, cachePath, fetch, now });
    expect(fetch.calls).toEqual([{ url: `${PUBLIC_REGISTRY}@tidegap%2fcli/latest`, headers: {} }]);
  });

  it("npm_config_registry honoured: a mirror with or without a trailing slash; junk falls back", async () => {
    const fetch = registry();
    await checkForUpdateWhenStale({ env: { npm_config_registry: "https://npm.example.test/repo" }, envFile: null, cachePath, fetch, now });
    expect(fetch.calls[0]!.url).toBe("https://npm.example.test/repo/@tidegap%2fcli/latest");
    expect(latestUrl({ npm_config_registry: "http://127.0.0.1:4873/" })).toBe("http://127.0.0.1:4873/@tidegap%2fcli/latest");
    for (const junk of ["", "  ", "not a url", "file:///etc/passwd", "ftp://x/", "javascript:alert(1)"]) {
      expect(latestUrl({ npm_config_registry: junk })).toBe(`${PUBLIC_REGISTRY}@tidegap%2fcli/latest`);
    }
  });

  it("a registry URL keeps only its origin and path: no user, token, query or fragment reaches the request", () => {
    expect(latestUrl({ npm_config_registry: "https://me:s3cret@npm.example.test/a/../repo?token=s3cret#frag" })).toBe(
      "https://npm.example.test/repo/@tidegap%2fcli/latest",
    );
  });

  it("the whole request: GET, no header, no body, no redirect followed", async () => {
    const inits: unknown[] = [];
    const fetch = (async (_url, init) => (inits.push(init), new Response(JSON.stringify({ version: "1.3.0" })))) as RegistryFetch;
    await checkForUpdateWhenStale({ ...on, cachePath, fetch, now });
    expect(inits).toEqual([{ method: "GET", headers: {}, redirect: "manual", signal: expect.any(AbortSignal) }]);
  });

  it("an answer that is not JSON is ignored", async () => {
    seed({ checked_at: ago(30 * H), latest: "1.2.3" });
    const fetch = (async () => new Response("{not json")) as RegistryFetch;
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch, now })).toBe("failed");
    expect(readUpdateCache(cachePath)).toMatchObject({ latest: "1.2.3", error: "bad-response" });
  });

  it("timeout: error_at set, latest kept, and it returns although fetch never settles", async () => {
    seed({ checked_at: ago(30 * H), latest: "1.2.3" });
    const fetch = neverFetch();
    const started = Date.now();
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch, now, timeoutMs: 50 })).toBe("failed");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(readUpdateCache(cachePath)).toEqual({ checked_at: ago(30 * H), latest: "1.2.3", error_at: NOW.toISOString(), error: "timeout" });
    // Fresh for 6 hours after the error: no second request.
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch, now: () => new Date(NOW.getTime() + 5 * H), timeoutMs: 50 })).toBe("fresh");
    expect(fetch.calls).toBe(1);
  });

  it("offline (fetch rejects) and an HTTP error each record their word and keep latest", async () => {
    seed({ checked_at: ago(30 * H), latest: "1.2.3" });
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as RegistryFetch;
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch: offline, now })).toBe("failed");
    expect(readUpdateCache(cachePath)).toMatchObject({ latest: "1.2.3", error: "network", error_at: NOW.toISOString() });
    seed({ checked_at: ago(30 * H), latest: "1.2.3" });
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch: registry({}, 503), now })).toBe("failed");
    expect(readUpdateCache(cachePath)).toMatchObject({ latest: "1.2.3", error: "http" });
  });

  it("a non-semver version is ignored", async () => {
    for (const version of ["latest", "1.3", "", "1.3.0.0", 7, null]) {
      seed({ checked_at: ago(30 * H), latest: "1.2.3" });
      expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch: registry({ version }), now })).toBe("failed");
      expect(readUpdateCache(cachePath)).toMatchObject({ latest: "1.2.3", error: "bad-response" });
    }
    for (const body of [null, "1.3.0", [], { name: "@tidegap/cli" }]) {
      seed({ checked_at: ago(30 * H), latest: "1.2.3" });
      expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch: registry(body), now })).toBe("failed");
    }
  });

  it("a deprecated answer is ignored", async () => {
    seed({ checked_at: ago(30 * H), latest: "1.2.3" });
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch: registry({ version: "1.3.0", deprecated: "use 1.3.1" }), now })).toBe("failed");
    expect(readUpdateCache(cachePath)).toMatchObject({ latest: "1.2.3", error: "bad-response" });
  });

  it("a success clears an earlier error", async () => {
    seed({ checked_at: ago(30 * H), latest: "1.2.3", error_at: ago(7 * H), error: "timeout" });
    expect(await checkForUpdateWhenStale({ ...on, cachePath, fetch: registry(), now })).toBe("checked");
    expect(readUpdateCache(cachePath)).toEqual({ checked_at: NOW.toISOString(), latest: "1.3.0", error_at: null, error: null });
  });

  it("an unwritable cache folder never throws", async () => {
    writeFileSync(join(dir, "file"), "");
    expect(await checkForUpdateWhenStale({ ...on, cachePath: join(dir, "file", "update-check.json"), fetch: registry(), now })).toBe("failed");
    expect(await checkForUpdateWhenStale({ ...on, cachePath: join(dir, "file", "update-check.json"), fetch: registry(), now })).toBe("failed");
  });
});

describe("Node's own fetch against a loopback registry (no real registry)", () => {
  interface Seen {
    method: string | undefined;
    url: string | undefined;
    headers: IncomingHttpHeaders;
  }

  /** A loopback server; `answer` writes each response. Returns its base URL, the requests seen and a close. */
  async function loopback(answer: (res: ServerResponse, seen: Seen[]) => void) {
    const seen: Seen[] = [];
    const closed: Promise<void>[] = [];
    const server = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      closed.push(new Promise((r) => req.socket.once("close", () => r())));
      answer(res, seen);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    return {
      base: `http://127.0.0.1:${port}`,
      seen,
      closed,
      close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
    };
  }

  const ask = (url: string, timeoutMs = 5_000) => askRegistry({ fetch: globalThis.fetch, url, timeoutMs, valid: () => true });

  it("one GET of the package's latest; only Node's default headers, no authorization, no body", async () => {
    const srv = await loopback((res) => res.end(JSON.stringify({ version: "1.3.0" })));
    try {
      const url = latestUrl({ npm_config_registry: `http://me:s3cret@${srv.base.slice("http://".length)}/repo?x=1` });
      expect(await ask(url)).toEqual({ latest: "1.3.0" });
      expect(srv.seen).toHaveLength(1);
      const [req] = srv.seen;
      expect(req!.method).toBe("GET");
      expect(req!.url).toBe("/repo/@tidegap%2fcli/latest");
      // Node's fetch defaults only: no cookie, no authorization, no body, no Tidegap name or version.
      const defaults = ["host", "connection", "accept", "accept-language", "sec-fetch-mode", "user-agent", "accept-encoding"];
      expect(Object.keys(req!.headers).filter((k) => !defaults.includes(k))).toEqual([]);
      expect(req!.headers["user-agent"]).toMatch(/^(node|undici)$/);
      expect(JSON.stringify(req!.headers)).not.toMatch(/tidegap|s3cret|1\.\d+\.\d+/i);
    } finally {
      await srv.close();
    }
  });

  it("a redirect is not followed", async () => {
    const srv = await loopback((res) => {
      res.writeHead(302, { location: "/elsewhere" });
      res.end();
    });
    try {
      expect(await ask(`${srv.base}/@tidegap%2fcli/latest`)).toEqual({ error: "http" });
      expect(srv.seen.map((s) => s.url)).toEqual(["/@tidegap%2fcli/latest"]);
    } finally {
      await srv.close();
    }
  });

  it("an answer longer than the bound is not read on", async () => {
    const srv = await loopback((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const chunk = "x".repeat(64 * 1024);
      // Twice the bound, in chunks: the reader stops after the bound.
      for (let sent = 0; sent < 2 * MAX_ANSWER_BYTES; sent += chunk.length) res.write(chunk);
      res.end();
    });
    try {
      expect(await ask(`${srv.base}/@tidegap%2fcli/latest`)).toEqual({ error: "bad-response" });
    } finally {
      await srv.close();
    }
  });

  it("a registry that never answers: timeout, and the socket is closed", async () => {
    const srv = await loopback(() => {
      // never answers
    });
    try {
      expect(await ask(`${srv.base}/@tidegap%2fcli/latest`, 200)).toEqual({ error: "timeout" });
      await vi.waitFor(() => expect(srv.closed).toHaveLength(1));
      await srv.closed[0];
    } finally {
      await srv.close();
    }
  });
});

describe("off (each key, env and env file): no fetch", () => {
  const cases: [string, NodeJS.ProcessEnv, string | null][] = [
    ["TIDEGAP_UPDATE_CHECK=off in the env", { TIDEGAP_UPDATE_CHECK: "off" }, null],
    ["DO_NOT_TRACK=1 in the env", { DO_NOT_TRACK: "1" }, null],
    ["TIDEGAP_UPDATE_CHECK=off in the env file", {}, "TIDEGAP_UPDATE_CHECK=off\n"],
    ["DO_NOT_TRACK=1 in the env file", {}, "DO_NOT_TRACK=1\n"],
    ["off in the file wins over on in the env", { TIDEGAP_UPDATE_CHECK: "on" }, "TIDEGAP_UPDATE_CHECK=0\n"],
  ];
  for (const [name, env, file] of cases) {
    it(name, async () => {
      if (file !== null) writeFileSync(envFile, file);
      const fetch = registry();
      const opts = { env, envFile: file === null ? null : envFile, cachePath, fetch, now };
      expect(await checkForUpdateWhenStale(opts)).toBe("off");
      expect(await checkForUpdateWhenStale(opts)).toBe("off");
      expect(fetch.calls).toHaveLength(0);
      expect(readUpdateCache(cachePath)).toBeUndefined();
    });
  }
});

describe("the lock", () => {
  it("two concurrent writers with a 5 s fetch: one fetch", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let calls = 0;
      const slow = (async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 5_000));
        return new Response(JSON.stringify({ version: "1.3.0" }));
      }) as RegistryFetch;
      const opts = { ...on, cachePath, fetch: slow, now, timeoutMs: 10_000 };
      const first = checkForUpdateWhenStale(opts);
      const second = checkForUpdateWhenStale(opts);
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await Promise.all([first, second])).sort()).toEqual(["busy", "checked"]);
      expect(calls).toBe(1);
      // The lock is released: the cache is fresh, so a third call asks nothing either.
      expect(await checkForUpdateWhenStale(opts)).toBe("fresh");
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the callers never wait on the registry", () => {
  it("the tick: its work and its line come first, then the check ends within its timeout", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    const fetch = neverFetch();
    const asked = ((url, init) => (lines.push("fetch"), fetch(url, init))) as RegistryFetch;
    const db = join(dir, "queue.db");
    const started = Date.now();
    const code = await runTick({
      db,
      once: true,
      notify: false,
      envFile: join(dir, "no-env"),
      updateCheck: { env: {}, cachePath, fetch: asked, now, timeoutMs: 100 },
    });
    expect(code).toBe(0);
    const line = lines.findIndex((l) => l.startsWith("tick:"));
    expect(line).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf("fetch")).toBeGreaterThan(line);
    expect(fetch.calls).toBe(1);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(readUpdateCache(cachePath)).toMatchObject({ error: "timeout", latest: null });
  });

  it("the tick on a fresh cache asks nothing", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    seed({ checked_at: ago(H), latest: "1.2.3" });
    const fetch = registry();
    await runTick({ db: join(dir, "queue.db"), once: true, notify: false, envFile: join(dir, "no-env"), updateCheck: { env: {}, cachePath, fetch, now } });
    expect(fetch.calls).toHaveLength(0);
  });

  it("the page server starts while the check is still pending", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const order: string[] = [];
    const fetch = neverFetch();
    await uiAction({ open: false }, "1.2.3", {
      updateCheck: () => {
        order.push("check");
        // The real gate and asker with a stale cache and a request that never settles.
        return checkForUpdateWhenStale({ ...on, cachePath, fetch, now, timeoutMs: 60_000 });
      },
      run: async (o) => {
        order.push(`serve ${o?.cliVersion}`);
        return 0;
      },
    });
    expect(order).toEqual(["check", "serve 1.2.3"]);
    expect(exit).toHaveBeenCalledWith(0);
    // The request went out after the server started, and is still pending.
    await vi.waitFor(() => expect(fetch.calls).toBe(1));
  });
});
