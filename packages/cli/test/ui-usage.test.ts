/**
 * `GET /api/usage`, `limits` in `/api/summary`, Later → after limit reset
 * from the usage cache and `/api/usage/statusline` (Connect Claude Code).
 * Fixture cache, config, logs and settings under a
 * temp dir; no network, no Keychain.
 */

import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { mockGridFeed, TaskStore } from "@tidegap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { guardedCommand } from "../src/commands/statusline-setup.js";
import { ClientRegistry } from "../src/ui/clients.js";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import {
  usageLimitResetSource,
  usageProvider,
  writeUsageCache,
  type FetchLike,
  type SecurityRunner,
  type UsageDocumentOptions,
} from "../src/usage/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, "fixtures", "usage");
const UI_DIR = join(HERE, "..", "ui");
const TOKEN = "page-token-0123456789";
const SECRET = "sk-ant-oat01-FIXTURE-TOKEN-do-not-leak";
const H = 3_600_000;

describe("usage over the ui API", () => {
  let dir: string;
  let ui: UiServer;
  let clientToken: string;
  let spendCalls: number;
  let keychainCalls: number;
  let fetchCalls: number;

  const cachePath = () => join(dir, "usage.json");
  const keychain: SecurityRunner = async () => {
    keychainCalls++;
    return { code: 0, stdout: readFileSync(join(FIX, "credentials-oauth.json"), "utf8"), timedOut: false };
  };

  function seedCache(fivePct: number, fetchedAt = new Date()): Date {
    const reset = new Date(Date.now() + 2 * H);
    writeUsageCache(
      {
        version: 1,
        claude: {
          statusline: {
            fetched_at: fetchedAt.toISOString(),
            data: {
              five_hour: { pct: fivePct, resets_at: reset.toISOString() },
              seven_day: { pct: 40, resets_at: new Date(Date.now() + 72 * H).toISOString() },
              scoped: [],
            },
          },
        },
      },
      cachePath(),
    );
    return reset;
  }

  async function start(read: Partial<UsageDocumentOptions> = {}, summaryTimeoutMs = 200): Promise<void> {
    const base: UsageDocumentOptions = {
      cachePath: cachePath(),
      configPath: join(dir, "config"),
      env: {},
      home: join(dir, "home"),
      credentials: { platform: "darwin", runSecurity: keychain, readFile: () => undefined },
      ...read,
    };
    const provider = usageProvider(base, summaryTimeoutMs);
    ui = await startUiServer({
      token: TOKEN,
      dbPath: join(dir, "queue.db"),
      assetDir: UI_DIR,
      stateDir: dir,
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      pollMs: 50,
      limitReset: usageLimitResetSource(base),
      // The same provider `tidegap ui` uses, with this test's home, Keychain and fetch.
      usage: (opts) => {
        if (opts.spend) spendCalls++;
        return provider(opts);
      },
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-ui-usage-"));
    cpSync(join(FIX, "claude-projects"), join(dir, "home", ".claude", "projects"), { recursive: true });
    ({ token: clientToken } = new ClientRegistry(dir).add({ name: "Chrome", kind: "extension" }));
    spendCalls = 0;
    keychainCalls = 0;
    fetchCalls = 0;
  });
  afterEach(async () => {
    await ui?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (path: string, token: string | null, origin?: string, method = "GET") =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const headers: Record<string, string> = { host: `127.0.0.1:${ui.port}` };
      if (token) headers.authorization = `Bearer ${token}`;
      if (origin) headers.origin = origin;
      const req = request({ host: "127.0.0.1", port: ui.port, path, method, headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });

  it("GET /api/usage: usage/v1 for the page and a client token; 401 without one; 403 from a foreign origin", async () => {
    seedCache(72);
    await start();
    const page = await call("/api/usage", TOKEN);
    expect(page.status).toBe(200);
    const doc = JSON.parse(page.body);
    expect(doc).toMatchObject({ schema: "usage/v1", claude: { status: "ok", five_hour: { pct: 72 } }, codex: { status: "not_found" } });
    expect(doc.line).toMatch(/^Claude 5h: 72%, resets /);
    expect(doc).not.toHaveProperty("claude_spend");
    expect((await call("/api/usage", clientToken, "chrome-extension://abcdefghijklmnop")).status).toBe(200);
    expect((await call("/api/usage", null)).status).toBe(401);
    expect((await call("/api/usage", TOKEN, "https://evil.example")).status).toBe(403);
    expect((await call("/api/usage", TOKEN, undefined, "POST")).status).toBe(405);
    expect(spendCalls).toBe(0);
  });

  it("?spend=1 adds claude_spend from the logs", async () => {
    seedCache(72);
    await start();
    const doc = JSON.parse((await call("/api/usage?spend=1", TOKEN)).body);
    expect(spendCalls).toBe(1);
    expect(doc.claude_spend).toMatchObject({ window: { basis: "five_hour" }, note: "API list-price estimate, not billed" });
  });

  describe("spend is closed for the extension", () => {
    const EXT_ORIGIN = "chrome-extension://abcdefghijklmnop";
    // A fixed document from a stub reader: no log is scanned, and the page body must be this JSON, byte for byte.
    const doc = (spend: boolean) => ({
      schema: "usage/v1",
      generated_at: "2026-01-05T10:00:00.000Z",
      claude: { status: "ok", stale: false, scoped: [] },
      ...(spend ? { claude_spend: { sessions: [{ session_id: "s-1", project: "proj-a" }] } } : {}),
      codex: { status: "ok", ...(spend ? { sessions: [{ session_id: "c-1" }] } : {}) },
      line: "",
    });
    let reads: boolean[];
    let mac: string;

    beforeEach(async () => {
      reads = [];
      mac = new ClientRegistry(dir).add({ name: "Mac", kind: "macos" }).token;
      ui = await startUiServer({
        token: TOKEN,
        dbPath: join(dir, "queue.db"),
        assetDir: UI_DIR,
        stateDir: dir,
        feed: mockGridFeed(),
        defaultRegion: "FR",
        quota: () => ({}),
        daemonStatus: () => "unknown",
        usage: async (opts) => {
          reads.push(opts.spend);
          return doc(opts.spend) as never;
        },
      });
    });

    it("an extension token with spend: 403 like /api/status, and the usage reader is not called", async () => {
      for (const path of ["/api/usage?spend=1", "/api/usage?spend=true"]) {
        for (const origin of [EXT_ORIGIN, undefined]) {
          const res = await call(path, clientToken, origin);
          expect(res.status).toBe(403);
          expect(JSON.parse(res.body)).toEqual(JSON.parse((await call("/api/status", clientToken, origin)).body));
        }
      }
      // A macos token from an extension origin is an extension caller too.
      expect((await call("/api/usage?spend=1", mac, EXT_ORIGIN)).status).toBe(403);
      expect(reads).toEqual([]);
    });

    it("the page token from an extension origin: refused, as for /api/status", async () => {
      const res = await call("/api/usage?spend=1", TOKEN, EXT_ORIGIN);
      expect(res.status).toBe(403);
      expect(res.body).toBe((await call("/api/status", TOKEN, EXT_ORIGIN)).body);
      expect(reads).toEqual([]);
    });

    it("an extension token without spend: the document without spend fields", async () => {
      const res = await call("/api/usage", clientToken, EXT_ORIGIN);
      expect(res.status).toBe(200);
      expect(res.body).toBe(JSON.stringify(doc(false)));
      expect(reads).toEqual([false]);
    });

    it("no other spelling of the request gets the spend detail with an extension token", async () => {
      // A forged page origin or none, a repeated parameter, an encoded name, empty and trailing segments: still refused.
      for (const path of ["/api/usage?spend=1&spend=0", "/api/usage?%73pend=1", "/api//usage/?spend=true"]) {
        for (const origin of [`http://127.0.0.1:${ui.port}`, undefined]) {
          expect((await call(path, clientToken, origin)).status, `${path} ${origin ?? "no origin"}`).toBe(403);
        }
      }
      // Any other value asks the reader without spend; HEAD and OPTIONS are not GET; a token in the query is no token.
      for (const path of ["/api/usage?spend=TRUE", "/api/usage?spend=yes", "/api/usage?spend=0&spend=1"]) {
        expect((await call(path, clientToken)).body, path).toBe(JSON.stringify(doc(false)));
      }
      for (const method of ["HEAD", "OPTIONS"]) expect((await call("/api/usage?spend=1", clientToken, undefined, method)).status).toBe(405);
      expect((await call(`/api/usage?spend=1&token=${clientToken}`, null)).status).toBe(401);
      expect((await call("/api/USAGE?spend=1", clientToken)).status).toBe(404);
      expect(reads).toEqual([false, false, false]);
    });

    it("the page token and a macos token keep spend; the page body is the reader's document, unchanged", async () => {
      for (const token of [TOKEN, mac]) {
        const res = await call("/api/usage?spend=1", token);
        expect(res.status).toBe(200);
        expect(res.body).toBe(JSON.stringify(doc(true)));
      }
      expect((await call("/api/usage", TOKEN)).body).toBe(JSON.stringify(doc(false)));
      expect(reads).toEqual([true, true, false]);
    });
  });

  it("/api/summary carries limits from a fresh cache", async () => {
    const reset = seedCache(72);
    await start();
    const body = JSON.parse((await call("/api/summary", clientToken)).body);
    expect(body.limits).toEqual({
      line: expect.stringMatching(/^Claude 5h: 72%, resets /),
      status: "ok",
      window: "five_hour",
      pct: 72,
      resets_at: reset.toISOString(),
    });
  });

  it("a hanging usage API: /api/summary answers within the cap with the last good line", async () => {
    // A stale statusline reading and the OAuth read on: the server fetches, and the fetch never answers.
    seedCache(72, new Date(Date.now() - 2 * H));
    writeFileSync(join(dir, "config"), "TIDEGAP_USAGE_OAUTH=1\n");
    const hang: FetchLike = (_url, init) => {
      fetchCalls++;
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    await start({ fetch: hang });
    const t0 = Date.now();
    const res = await call("/api/summary", clientToken);
    expect(Date.now() - t0).toBeLessThan(2_000);
    const body = JSON.parse(res.body);
    expect(fetchCalls).toBe(1);
    expect(body.limits.status).toBe("ok");
    // A reset after midnight reads "Wed 00:00", one on the same day "14:00" (clockLabel).
    expect(body.limits.line).toMatch(/^Claude 5h: 72%, resets (?:[A-Z][a-z]{2} )?\d{2}:\d{2} \(as of /);
    expect(res.body).not.toContain(SECRET);
  });

  it("no reading at all: an empty line, so the native clients show nothing", async () => {
    await start();
    const body = JSON.parse((await call("/api/summary", TOKEN)).body);
    expect(body.limits).toMatchObject({ status: "unavailable", line: "", pct: null });
  });

  it("TIDEGAP_USAGE=off in ~/.tidegap/config: limits disabled, the credential reader never runs", async () => {
    seedCache(72);
    writeFileSync(join(dir, "config"), "TIDEGAP_USAGE=off\nTIDEGAP_USAGE_OAUTH=1\n");
    await start();
    const body = JSON.parse((await call("/api/summary", clientToken)).body);
    expect(body.limits).toEqual({ line: "", status: "disabled", window: null, pct: null, resets_at: null });
    expect(JSON.parse((await call("/api/usage", TOKEN)).body).claude.status).toBe("disabled");
    expect(keychainCalls).toBe(0);
  });

  it("no answer leaks the fixture token after a live OAuth read", async () => {
    writeFileSync(join(dir, "config"), "TIDEGAP_USAGE_OAUTH=1\n");
    const ok: FetchLike = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => JSON.parse(readFileSync(join(FIX, "oauth-usage-ok.json"), "utf8")),
    });
    await start({ fetch: ok });
    for (const path of ["/api/usage", "/api/usage?spend=1", "/api/summary"]) {
      const res = await call(path, TOKEN);
      expect(res.status).toBe(200);
      expect(res.body).not.toContain(SECRET);
      expect(res.body).not.toMatch(/accessToken|refreshToken/);
    }
    expect(readFileSync(cachePath(), "utf8")).not.toContain(SECRET);
  });

  it("Later → After limit reset is available on a Claude task when the cache knows the reset", async () => {
    const reset = seedCache(100);
    const store = new TaskStore({ dbPath: join(dir, "queue.db") });
    const body = (provider: string) => JSON.stringify({ type: "provider_call", provider, model: "claude-sonnet-5", prompt: "p" });
    const row = (id: string, provider: string) => ({
      taskId: id,
      status: "scheduled" as const,
      enqueuedAt: new Date().toISOString(),
      scheduledFor: new Date(Date.now() + H).toISOString(),
      deadline: new Date(Date.now() + 24 * H).toISOString(),
      region: "FR",
      title: id,
      bodyJson: body(provider),
    });
    store.upsert(row("claude", "claude-code"));
    store.upsert(row("openai", "openai"));
    store.close();
    await start();
    const list = JSON.parse((await call("/api/tasks?status=scheduled", clientToken)).body) as {
      tasks: Array<{ task_id: string; later_options: Array<Record<string, unknown>> }>;
    };
    const opt = (id: string) => list.tasks.find((t) => t.task_id === id)!.later_options.find((o) => o.preset === "after_limit_reset");
    expect(opt("claude")).toMatchObject({ available: true, not_before: new Date(reset.getTime() + 5 * 60_000).toISOString() });
    // Not a Claude subscription task: the reset-time fallback stays.
    expect(opt("openai")).toMatchObject({ available: false, reason: "needs the reset time" });
  });
});

describe("/api/usage/statusline: the statusLine state and Connect Claude Code", () => {
  let dir: string;
  let ui: UiServer;
  let settings: string;
  let launcher: string[];
  let extToken: string;
  let macToken: string;
  const EXT = "chrome-extension://abcdefghijklmnop";

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tidegap-ui-statusline-"));
    settings = join(dir, "home", ".claude", "settings.json");
    mkdirSync(dirname(settings), { recursive: true });
    mkdirSync(join(dir, "bin"));
    launcher = [join(dir, "bin", "node"), join(dir, "bin", "index.js")];
    for (const p of launcher) writeFileSync(p, "");
    const registry = new ClientRegistry(dir);
    extToken = registry.add({ name: "Chrome", kind: "extension" }).token;
    macToken = registry.add({ name: "Mac", kind: "macos" }).token;
    ui = await startUiServer({
      token: TOKEN,
      dbPath: join(dir, "queue.db"),
      assetDir: UI_DIR,
      stateDir: dir,
      feed: mockGridFeed(),
      defaultRegion: "FR",
      quota: () => ({}),
      daemonStatus: () => "unknown",
      pollMs: 50,
      statusline: { settingsPath: settings, launcher },
    });
  });
  afterEach(async () => {
    await ui?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (method: string, token: string, opts: { origin?: string; body?: string } = {}) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const headers: Record<string, string> = { host: `127.0.0.1:${ui.port}`, authorization: `Bearer ${token}` };
      if (opts.origin) headers.origin = opts.origin;
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      const req = request({ host: "127.0.0.1", port: ui.port, path: "/api/usage/statusline", method, headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end(opts.body);
    });
  const seed = (statusLine?: unknown, extra: Record<string, unknown> = {}) =>
    writeFileSync(settings, JSON.stringify({ model: "opus", ...extra, ...(statusLine ? { statusLine } : {}) }));

  it("GET with the page token and a macos token: the state and the install-hook command", async () => {
    seed({ type: "command", command: "echo me" });
    const want = { state: "other", settings, command: `${launcher.join(" ")} usage install-hook` };
    for (const token of [TOKEN, macToken]) {
      const res = await call("GET", token);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual(want);
    }
    expect((await call("DELETE", TOKEN)).status).toBe(405);
  });

  it("an extension, by origin or by token, gets 403 on GET and POST; the file is unchanged (AE7)", async () => {
    seed({ type: "command", command: "echo me" });
    const bytes = readFileSync(settings);
    for (const [token, origin] of [[extToken, EXT], [extToken, undefined], [macToken, EXT], [TOKEN, EXT]] as const) {
      for (const method of ["GET", "POST"]) {
        expect((await call(method, token, { origin })).status, `${method} ${origin ?? "no origin"}`).toBe(403);
      }
    }
    expect(readFileSync(settings).equals(bytes)).toBe(true);
  });

  it("POST wraps the user's statusLine; a second POST answers already; a macos token may connect (AE7)", async () => {
    seed({ type: "command", command: "echo me", padding: 2 });
    const first = await call("POST", TOKEN);
    expect([first.status, JSON.parse(first.body)]).toEqual([200, { result: "wrapped", state: "connected" }]);
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toEqual({ type: "command", command: guardedCommand(launcher, "echo me"), padding: 2 });
    expect(JSON.parse((await call("POST", TOKEN)).body)).toEqual({ result: "already", state: "connected" });
    expect(JSON.parse((await call("GET", TOKEN)).body).state).toBe("connected");
    seed();
    expect(JSON.parse((await call("POST", macToken)).body)).toEqual({ result: "registered", state: "connected" });
  });

  it("POST with a body gets 400 and writes nothing (AE7)", async () => {
    seed({ type: "command", command: "echo me" });
    const bytes = readFileSync(settings);
    const res = await call("POST", TOKEN, { body: "{}" });
    expect(res.status).toBe(400);
    expect(readFileSync(settings).equals(bytes)).toBe(true);
  });

  it("a file that is not a JSON object: GET names the reason; POST is 409 with the rule; the bytes stay (AE6)", async () => {
    writeFileSync(settings, "[1]");
    expect(JSON.parse((await call("GET", TOKEN)).body)).toMatchObject({ state: "unreadable", reason: "is not a JSON object" });
    const res = await call("POST", TOKEN);
    expect([res.status, JSON.parse(res.body)]).toEqual([
      409,
      { error: `Tidegap cannot read ${settings}, so it cannot connect: is not a JSON object.` },
    ]);
    expect(readFileSync(settings, "utf8")).toBe("[1]");
  });

  it.skipIf(process.getuid?.() === 0)("a write that fails: 500 with a fixed body, no path; the file is unchanged", async () => {
    seed({ type: "command", command: "echo me" });
    const bytes = readFileSync(settings);
    chmodSync(dirname(settings), 0o500);
    try {
      const res = await call("POST", TOKEN);
      expect([res.status, JSON.parse(res.body)]).toEqual([500, { error: "could not update the Claude Code settings" }]);
      expect(res.body).not.toContain(dir);
    } finally {
      chmodSync(dirname(settings), 0o700);
    }
    expect(readFileSync(settings).equals(bytes)).toBe(true);
  });

  it("no answer carries another value of the settings file, also when the file is malformed", async () => {
    seed({ type: "command", command: "echo me" }, { env: { ANTHROPIC_API_KEY: SECRET } });
    const bodies = [(await call("GET", TOKEN)).body, (await call("POST", TOKEN)).body, (await call("GET", TOKEN)).body];
    writeFileSync(settings, `{"env": {"ANTHROPIC_API_KEY": ${SECRET}}}`);
    const get = await call("GET", TOKEN);
    const post = await call("POST", TOKEN);
    expect(JSON.parse(get.body)).toMatchObject({ state: "unreadable", reason: "is not valid JSON" });
    expect([post.status, JSON.parse(post.body).error]).toEqual([409, expect.stringContaining("is not valid JSON")]);
    for (const b of [...bodies, get.body, post.body]) {
      expect(b).not.toContain(SECRET);
      expect(b).not.toContain("echo me");
    }
  });
});
