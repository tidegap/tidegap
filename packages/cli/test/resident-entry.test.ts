/**
 * The resident entries: the executable routes `channels serve` and `ui` in
 * the argv shapes the daemon units, the Mac app and the docs use to
 * `dist/entries/*.js`, and every other argv to the program. Each routed
 * shape behaves as the program's command: the same stdout, stderr, exit
 * code, SIGTERM stop, ledger and discovery writes. Runs the built CLI
 * (`pnpm build` first) in temp homes, with the service tools shimmed.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TaskStore } from "@tidegap/core";
import type { Command, Option } from "commander";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startFakeTelegram, type FakeTelegram } from "../../core-ts/test/fixtures/fake-telegram.js";
import { BOT_ID_META_KEY, LISTENER_META_KEY, OFFSET_META_KEY } from "../src/channels/serve.js";
import { parseArgs as parseChannelsServe } from "../src/entries/channels-serve.js";
import { parseArgs as parseUi } from "../src/entries/ui-server.js";
import { buildProgram } from "../src/program.js";
import { channelsSystemdService } from "../src/platform/linux.js";
import { channelsLaunchdPlist } from "../src/platform/macos.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(cliRoot, "dist", "index.js");
const program = pathToFileURL(join(cliRoot, "dist", "program.js")).href;
const TOKEN = "777:resident-entry-token";
const PAIRED = 42;

/** Both ways to run an argv: the executable (routed) and the program's parser, as the 0.30.0 executable did. */
const WAYS = {
  entry: (args: string[]) => [entry, ...args],
  program: (args: string[]) => ["--input-type=module", "-e", `const { runCli } = await import(${JSON.stringify(program)}); runCli(["node", "tidegap", ...${JSON.stringify(args)}]);`],
} as const;
type Way = keyof typeof WAYS;

let shims: string;
beforeAll(() => {
  if (!existsSync(join(cliRoot, "dist", "entries", "channels-serve.js"))) throw new Error("build the CLI first: dist/entries is missing");
  shims = mkdtempSync(join(tmpdir(), "tidegap-resident-shims-"));
  // The service tools and the browser opener answer nothing, so no test reads or opens anything of the user's.
  for (const name of ["launchctl", "systemctl", "pmset", "osascript", "security", "terminal-notifier", "open", "xdg-open", "ps"]) {
    writeFileSync(join(shims, name), "#!/bin/sh\nexit 1\n");
    chmodSync(join(shims, name), 0o755);
  }
});
afterAll(() => rmSync(shims, { recursive: true, force: true }));

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tidegap-resident-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** A home of its own per way, so the two runs write separate ledgers and discovery files. */
function homeFor(way: Way): string {
  const h = join(home, way);
  mkdirSync(join(h, ".tidegap"), { recursive: true });
  return h;
}

function envFor(h: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${shims}:${process.env.PATH ?? ""}`,
    HOME: h,
    TIDEGAP_HOME: join(h, ".tidegap"),
    XDG_CONFIG_HOME: join(h, ".config"),
    NO_COLOR: "1",
    TIDEGAP_USAGE: "off",
    TIDEGAP_UPDATE_CHECK: "off",
    TIDEGAP_NO_NOTIFY: "1",
    NODE_DISABLE_COMPILE_CACHE: "1",
    ...extra,
  };
}

function runSync(argv: string[], env: Record<string, string>) {
  const r = spawnSync(process.execPath, argv, { encoding: "utf8", env, cwd: env.HOME, timeout: 30_000 });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

interface Daemon {
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  out: () => string;
  err: () => string;
  waitFor: (re: RegExp, stream?: "out" | "err") => Promise<RegExpMatchArray>;
  stop: () => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startDaemon(argv: string[], env: Record<string, string>): Daemon {
  const child = spawn(process.execPath, argv, { env, cwd: env.HOME, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => child.on("exit", (code, signal) => res({ code, signal })));
  return {
    exited,
    out: () => out,
    err: () => err,
    async waitFor(re, stream = "out") {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const m = (stream === "out" ? out : err).match(re);
        if (m) return m;
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`no ${re} on std${stream}; stdout: ${out} stderr: ${err}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    async stop() {
      if (child.exitCode === null) child.kill("SIGTERM");
      return exited;
    },
  };
}

/** A port nobody listens on. */
async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  await new Promise((r) => srv.close(r));
  return port;
}

/** Stamps and the per-run token replaced, so two runs compare. */
const normalize = (text: string, h: string) =>
  text
    .replaceAll(h, "<home>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<time>")
    .replace(/#token=[\w-]+/g, "#token=<token>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")
    // Node 22 without a better-sqlite3 build falls back to node:sqlite and warns with the pid.
    .replace(/\(node:\d+\)/g, "(node:<pid>)");

/** stderr without Node's node:sqlite warning (Node 22 when better-sqlite3 is not built). */
const withoutSqliteWarning = (text: string) => text.replace(/^\(node:\d+\) ExperimentalWarning: SQLite[^\n]*\n\(Use `node --trace-warnings[^\n]*\n/m, "");

describe("routing", () => {
  /**
   * A copy of the package whose program throws on load: a routed argv never
   * reaches it, any other argv does. node_modules links to the real one.
   */
  let pkg: string;
  beforeAll(() => {
    // Under a `cli` folder, as installed: a `tidegap` link runs the entry only from `.../cli/dist/index.js`.
    pkg = join(mkdtempSync(join(tmpdir(), "tidegap-resident-pkg-")), "cli");
    mkdirSync(pkg);
    cpSync(join(cliRoot, "dist"), join(pkg, "dist"), { recursive: true });
    cpSync(join(cliRoot, "package.json"), join(pkg, "package.json"));
    symlinkSync(join(cliRoot, "node_modules"), join(pkg, "node_modules"));
    symlinkSync(join(cliRoot, "ui"), join(pkg, "ui"));
    writeFileSync(join(pkg, "dist", "program.js"), 'throw new Error("the program was loaded");\n');
  });
  afterAll(() => rmSync(dirname(pkg), { recursive: true, force: true }));

  const viaCopy = (args: string[], extra: Record<string, string> = {}) => runSync([join(pkg, "dist", "index.js"), ...args], envFor(homeFor("entry"), extra));

  it("channels serve, with --once and --db in any order, never loads the program", () => {
    for (const args of [["channels", "serve", "--once"], ["channels", "serve", "--once", "--db", join(home, "q.db")], ["channels", "serve", "--db", join(home, "q.db"), "--once"]]) {
      const r = viaCopy(args);
      expect(r.stderr).not.toContain("the program was loaded");
      expect(r.stderr).toContain("no TIDEGAP_TELEGRAM_BOT_TOKEN");
      expect(r.status).toBe(1);
    }
  });

  /**
   * The listener unit `tidegap install` and `channels add telegram` write (and
   * every earlier version wrote) runs `<launcher> channels serve --db <path>`,
   * the launcher being `node <cli>/dist/index.js` or the `tidegap` link to it.
   * An update in place changes no unit: the next start takes the entry.
   */
  it("the LaunchAgent's and the systemd unit's command line reaches the entry without a new install", () => {
    const db = join(home, "queue.db");
    const link = join(home, "bin", "tidegap");
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(pkg, "dist", "index.js"), link);
    for (const launcher of [[process.execPath, join(pkg, "dist", "index.js")], [link]]) {
      const plist = channelsLaunchdPlist({ launcher, dbPath: db });
      const argv = [...plist.split("<key>ProgramArguments</key>")[1]!.split("</array>")[0]!.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);
      const unit = /^ExecStart=(.*)$/m.exec(channelsSystemdService({ launcher, dbPath: db }))![1]!.split(" ");
      expect(unit).toEqual(argv);
      expect(argv.slice(launcher.length)).toEqual(["channels", "serve", "--db", db]);
      const [cmd, ...rest] = argv;
      const r = spawnSync(cmd!, rest, { encoding: "utf8", env: envFor(homeFor("entry")), timeout: 30_000 });
      expect(r.stderr).not.toContain("the program was loaded");
      expect(r.stderr).toContain("no TIDEGAP_TELEGRAM_BOT_TOKEN");
      expect(r.status).toBe(1);
    }
  });

  it("the Mac app's `ui --no-open --port <n>` and the other ui shapes never load the program", async () => {
    const port = await freePort();
    for (const args of [["ui", "--no-open", "--port", String(port)], ["ui", "--port", String(port), "--no-open", "--db", join(home, "q.db"), "--region", "DE"]]) {
      const d = startDaemon([join(pkg, "dist", "index.js"), ...args], envFor(homeFor("entry")));
      await d.waitFor(/tidegap ui: http/);
      expect(await d.stop()).toEqual({ code: 0, signal: null });
      expect(withoutSqliteWarning(d.err())).toBe("");
    }
  });

  it("the Mac app's `ui --no-open` without a port never loads the program", () => {
    // A ledger path it cannot open stops it before it listens, so no test takes the default port.
    const r = viaCopy(["ui", "--no-open", "--db", home]);
    expect(r).toEqual({ stdout: "", stderr: "unable to open database file\n", status: 1 });
  });

  for (const args of [
    ["channels", "serve", "--help"],
    ["channels", "serve", "--once", "--once"],
    ["channels", "serve", "--db=x.db"],
    ["channels", "serve", "--db"],
    ["channels", "serve", "--db", "-x"],
    ["channels", "serve", "extra"],
    ["channels", "serve", "--port", "1"],
    ["channels", "list"],
    ["ui", "--help"],
    ["ui", "-h"],
    ["ui", "--port=0"],
    ["ui", "--port", "abc"],
    ["ui", "--port", "-1"],
    ["ui", "--open"],
    ["ui", "--once"],
    ["ui", "extra"],
    ["ui", "--no-open", "--no-open"],
    ["--help", "ui"],
  ]) {
    it(`argv ${JSON.stringify(args)} goes to the program`, () => {
      const r = viaCopy(args);
      expect(r.stderr).toContain("the program was loaded");
      expect(r.status).toBe(1);
    });
  }
});

describe("what each bundle carries", () => {
  // The page's view reads (core `storage/view-reads.ts`) are the page server's alone: the channels daemon, the tick and the CLI program stay without them.
  const VIEW_READS = [
    "countFinished", "countWaitingAfter", "countWaitingByDeadline", "getMany", "getTaskTimes", "jobRunTotals", "listFinishedOdd", "listFinishedPage", "listJobRuns",
    "listJobsThatMayNeedYou", "listTaskEventsOf", "listTaskTimes", "listUnreadCompleted", "listUnreadFailures", "listWaitingAfter", "listWaitingOddAfter", "unreadCompletedIds",
  ];
  const carried = (file: string) => {
    const code = readFileSync(join(cliRoot, "dist", file), "utf8");
    return VIEW_READS.filter((name) => new RegExp(`\\b${name}\\b`).test(code));
  };

  it("the channels daemon and the program carry none of the page's view reads; the page server carries every one", () => {
    expect(carried("entries/channels-serve.js")).toEqual([]);
    expect(carried("program.js")).toEqual([]);
    expect(carried("entries/ui-server.js")).toEqual(VIEW_READS);
  });
});

describe("an entry that fails to load", () => {
  it("leaves the argv to the program: help still prints, and the command reports the load error", () => {
    const pkg = join(mkdtempSync(join(tmpdir(), "tidegap-resident-broken-")), "cli");
    try {
      mkdirSync(pkg);
      cpSync(join(cliRoot, "dist"), join(pkg, "dist"), { recursive: true });
      cpSync(join(cliRoot, "package.json"), join(pkg, "package.json"));
      symlinkSync(join(cliRoot, "node_modules"), join(pkg, "node_modules"));
      for (const e of ["ui-server.js", "channels-serve.js"]) writeFileSync(join(pkg, "dist", "entries", e), 'throw new Error("the entry failed to load");\n');
      const env = envFor(homeFor("entry"));
      for (const args of [["ui", "--help"], ["channels", "serve", "--help"]]) {
        expect(runSync([join(pkg, "dist", "index.js"), ...args], env)).toEqual(runSync([entry, ...args], env));
      }
      for (const args of [["ui", "--no-open", "--db", home], ["channels", "serve", "--once"]]) {
        const r = runSync([join(pkg, "dist", "index.js"), ...args], env);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("Error: the entry failed to load");
      }
    } finally {
      rmSync(dirname(pkg), { recursive: true, force: true });
    }
  });
});

describe("a routed argv behaves as the program's command", () => {
  it("channels serve --once without a token: the same line on stderr and exit 1", () => {
    const got = Object.fromEntries((Object.keys(WAYS) as Way[]).map((w) => {
      const h = homeFor(w);
      const r = runSync(WAYS[w](["channels", "serve", "--once"]), envFor(h));
      return [w, { ...r, stderr: normalize(r.stderr, h) }];
    }));
    expect(got.entry).toEqual(got.program);
    expect(got.entry).toMatchObject({ status: 1, stdout: "" });
  });

  describe("with a paired chat on the fake Telegram", () => {
    /** A fake Telegram per way, so both runs see the same update ids. */
    const fakes: FakeTelegram[] = [];
    afterEach(async () => {
      await Promise.all(fakes.splice(0).map((tg) => tg.close()));
    });

    async function pairedHome(way: Way): Promise<{ h: string; db: string; tg: FakeTelegram; env: Record<string, string> }> {
      const h = homeFor(way);
      const db = join(h, "ledger", "q.db");
      mkdirSync(dirname(db), { recursive: true });
      const store = new TaskStore({ dbPath: db });
      store.insertChannel({ id: `telegram-${PAIRED}`, kind: "telegram", enabled: true, events: ["task_done"], config: { chat_id: PAIRED }, createdAt: new Date().toISOString() });
      store.close();
      const tg = await startFakeTelegram({ token: TOKEN, maxWaitMs: 20 });
      fakes.push(tg);
      tg.message(PAIRED, "/help");
      return { h, db, tg, env: envFor(h, { TIDEGAP_TELEGRAM_BOT_TOKEN: TOKEN, TIDEGAP_TELEGRAM_API_BASE: tg.baseUrl }) };
    }
    /** What a run left in the ledger: the listener's meta keys (without stamps) and the channels. */
    function ledgerWrites(db: string, h: string) {
      const store = new TaskStore({ dbPath: db });
      try {
        const meta = [OFFSET_META_KEY, BOT_ID_META_KEY, LISTENER_META_KEY].map((k) => [k, store.getMeta(k)]);
        return { meta: normalize(JSON.stringify(meta), h), channels: store.listChannels().map((c) => ({ id: c.id, enabled: c.enabled })), tasks: store.list().length };
      } finally {
        store.close();
      }
    }

    it("--once --db <path>: answers the chat, the same output, exit 0 and ledger writes", async () => {
      const got: Record<string, unknown> = {};
      for (const w of Object.keys(WAYS) as Way[]) {
        const { h, db, tg, env } = await pairedHome(w);
        // Not spawnSync: the fake Telegram answers from this process.
        const d = startDaemon(WAYS[w](["channels", "serve", "--once", "--db", db]), env);
        const exit = await d.exited;
        got[w] = { exit, stdout: d.out(), stderr: normalize(d.err(), h), reply: tg.sent(PAIRED).at(-1)?.slice(0, 40), ledger: ledgerWrites(db, h) };
      }
      expect(got.entry).toEqual(got.program);
      expect(got.entry).toMatchObject({ exit: { code: 0, signal: null }, reply: expect.stringMatching(/^Tidegap commands:/) });
    });

    it("stdout and stderr appended to the default channels.log above 5 MiB: both ways rotate it to .1 before the first Bot API call", async () => {
      const got: Record<string, unknown> = {};
      const old = Buffer.alloc(5 * 1024 * 1024 + 1, "x");
      for (const w of Object.keys(WAYS) as Way[]) {
        const { h, db, tg, env } = await pairedHome(w);
        const log = join(h, ".tidegap", "logs", "channels.log");
        mkdirSync(dirname(log), { recursive: true });
        writeFileSync(log, old, { mode: 0o600 });
        // As launchd and systemd open it: append.
        const fd = openSync(log, "a");
        const child = spawn(process.execPath, WAYS[w](["channels", "serve", "--once", "--db", db]), { env, cwd: env.HOME, stdio: ["ignore", fd, fd] });
        closeSync(fd);
        const exit = await new Promise((res) => child.on("exit", (code, signal) => res({ code, signal })));
        got[w] = {
          exit,
          rotated: readFileSync(`${log}.1`).equals(old),
          log: normalize(readFileSync(log, "utf8"), h),
          files: readdirSync(dirname(log)).sort(),
          reply: tg.sent(PAIRED).at(-1)?.slice(0, 40),
          ledger: ledgerWrites(db, h),
        };
      }
      expect(got.entry).toEqual(got.program);
      expect(got.entry).toMatchObject({ exit: { code: 0, signal: null }, rotated: true, files: ["channels.log", "channels.log.1"], reply: expect.stringMatching(/^Tidegap commands:/) });
    });

    it("the unit's `channels serve --db <path>`: the same output and ledger writes, and SIGTERM stops it", async () => {
      const got: Record<string, unknown> = {};
      for (const w of Object.keys(WAYS) as Way[]) {
        const { h, db, tg, env } = await pairedHome(w);
        const d = startDaemon(WAYS[w](["channels", "serve", "--db", db]), env);
        const deadline = Date.now() + 20_000;
        while (tg.sent(PAIRED).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        const { code, signal } = await d.stop();
        // A stop during a poll returns 1 and one between two polls 0, on both paths alike.
        expect([0, 1]).toContain(code);
        got[w] = { signal, stdout: d.out(), stderr: normalize(d.err(), h), reply: tg.sent(PAIRED).at(-1)?.slice(0, 40), ledger: ledgerWrites(db, h) };
      }
      expect(got.entry).toEqual(got.program);
      expect(got.entry).toMatchObject({ signal: null, reply: expect.stringMatching(/^Tidegap commands:/) });
    });
  });

  it("ui --no-open --port <n>: the same lines, the same answer, ui.json with the version, SIGTERM exit 0 and ui.json removed", async () => {
    const got: Record<string, unknown> = {};
    const version = (JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")) as { version: string }).version;
    for (const w of Object.keys(WAYS) as Way[]) {
      const h = homeFor(w);
      const port = await freePort();
      const d = startDaemon(WAYS[w](["ui", "--no-open", "--port", String(port)]), envFor(h));
      const [, url, token] = await d.waitFor(/tidegap ui: (http:\/\/[^#\s]+)#token=([\w-]+)/);
      const discovery = JSON.parse(readFileSync(join(h, ".tidegap", "ui.json"), "utf8")) as { pid: number; port: number; cli_version: string };
      const res = await fetch(new URL("/api/jobs", url), { headers: { authorization: `Bearer ${token}` } });
      const body = await res.text();
      const exit = await d.stop();
      got[w] = {
        exit,
        stdout: normalize(d.out(), h),
        stderr: normalize(d.err(), h),
        status: res.status,
        body,
        discovery: { port: discovery.port === port, cli_version: discovery.cli_version },
        discoveryLeft: existsSync(join(h, ".tidegap", "ui.json")),
      };
    }
    expect(got.entry).toEqual(got.program);
    expect(got.entry).toMatchObject({ exit: { code: 0, signal: null }, status: 200, discovery: { port: true, cli_version: version }, discoveryLeft: false });
  });

  it("ui --no-open with a ledger it cannot open: the same message and exit 1", () => {
    const got = Object.fromEntries((Object.keys(WAYS) as Way[]).map((w) => [w, runSync(WAYS[w](["ui", "--no-open", "--db", home]), envFor(homeFor(w)))]));
    expect(got.entry).toEqual(got.program);
    expect(got.entry).toEqual({ stdout: "", stderr: "unable to open database file\n", status: 1 });
  });

  it("ui on a port in use: the same message and exit 1", async () => {
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const got = Object.fromEntries((Object.keys(WAYS) as Way[]).map((w) => {
        const h = homeFor(w);
        const r = runSync(WAYS[w](["ui", "--no-open", "--port", String(port)]), envFor(h));
        return [w, { ...r, stderr: normalize(r.stderr, h) }];
      }));
      expect(got.entry).toEqual(got.program);
      expect(got.entry).toMatchObject({ status: 1, stderr: expect.stringContaining("EADDRINUSE") });
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});

describe("compile cache", () => {
  const hasCache = typeof (nodeModule as { enableCompileCache?: unknown }).enableCompileCache === "function";
  const cacheFiles = (h: string) => {
    const dir = join(h, ".tidegap", "cache", "node-compile-cache");
    return existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length : 0;
  };

  it.runIf(hasCache)("applies to a routed entry, and NODE_DISABLE_COMPILE_CACHE turns it off", () => {
    const h = homeFor("entry");
    const env = envFor(h);
    delete (env as Record<string, string | undefined>).NODE_DISABLE_COMPILE_CACHE;
    const first = runSync([entry, "channels", "serve", "--once"], env);
    // The entry is the only module loaded after the cache is on, so its file is what the cache holds.
    expect(cacheFiles(h)).toBeGreaterThan(0);
    expect(runSync([entry, "channels", "serve", "--once"], env)).toEqual(first);
    const off = homeFor("program");
    expect(runSync([entry, "channels", "serve", "--once"], envFor(off))).toEqual(first);
    expect(cacheFiles(off)).toBe(0);
  });
});

/**
 * The entries parse their argv without commander, so their option tables are
 * pinned to the program's: an option added to or changed in the program's
 * `ui` or `channels serve` (or a global one, which commander also reads after
 * the command) fails here until the entry is updated or left to fall
 * through; and every argv an entry accepts gives the options commander gives.
 */
describe("the entries parse as the program does", () => {
  const command = (path: string[]): Command => path.reduce<Command>((cmd, name) => cmd.commands.find((c) => c.name() === name)!, buildProgram());
  const table = (cmd: Command) =>
    // `implied` and `conflictsWith` are set by `.implies()` and `.conflicts()`, untyped in commander's declarations.
    cmd.options.map((o: Option & { implied?: unknown; conflictsWith?: string[] }) => ({ flags: o.flags, required: o.required, optional: o.optional, negate: o.negate, variadic: o.variadic, mandatory: o.mandatory, defaultValue: o.defaultValue, envVar: o.envVar, parser: typeof o.parseArg === "function", hidden: o.hidden, implied: o.implied, conflictsWith: o.conflictsWith }));
  const plain = { optional: false, negate: false, variadic: false, mandatory: false, defaultValue: undefined, envVar: undefined, parser: false, hidden: false, implied: undefined, conflictsWith: [] };

  it("the option tables are the ones the entries know", () => {
    expect(table(command([]))).toEqual([{ ...plain, flags: "-V, --version", required: false }]);
    expect(table(command(["ui"]))).toEqual([
      { ...plain, flags: "--db <path>", required: true },
      { ...plain, flags: "--port <port>", required: true, parser: true },
      { ...plain, flags: "--region <code>", required: true },
      { ...plain, flags: "--no-open", required: false, negate: true },
    ]);
    expect(table(command(["channels", "serve"]))).toEqual([
      { ...plain, flags: "--db <path>", required: true },
      { ...plain, flags: "--once", required: false },
    ]);
  });

  /** The options commander hands the command's action for `argv`. */
  async function viaCommander(path: string[], argv: string[]): Promise<Record<string, unknown>> {
    const program = buildProgram();
    let got: Record<string, unknown> | undefined;
    const cmd = path.reduce<Command>((c, name) => c.commands.find((x) => x.name() === name)!, program);
    cmd.action((opts: Record<string, unknown>) => {
      got = { ...opts };
    });
    for (const c of [program, ...program.commands, cmd]) c.exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
    await program.parseAsync(["node", "tidegap", ...argv]);
    if (!got) throw new Error(`commander ran no action for ${JSON.stringify(argv)}`);
    return got;
  }

  /** Every order of every subset of `options`, each with every value it lists. */
  function shapes(options: [string, string[]][]): string[][] {
    const out: string[][] = [];
    const walk = (left: [string, string[]][], acc: string[]) => {
      out.push(acc);
      left.forEach(([flag, values], i) => {
        const rest = left.filter((_, j) => j !== i);
        for (const v of values.length ? values : [undefined]) walk(rest, v === undefined ? [...acc, flag] : [...acc, flag, v]);
      });
    };
    walk(options, []);
    return out;
  }

  it("every ui argv the entry accepts gives commander's options", async () => {
    const all = shapes([["--no-open", []], ["--port", ["4000", "007", "0", "65536", "99999999999999999999"]], ["--db", ["q.db", "ui", "channels"]], ["--region", ["DE", "US-MIDA-PJM"]]]);
    expect(all.length).toBeGreaterThan(200);
    for (const rest of all) {
      const opts = parseUi(["ui", ...rest]);
      expect(opts, JSON.stringify(rest)).toBeDefined();
      const want = await viaCommander(["ui"], ["ui", ...rest]);
      expect({ ...opts, open: opts!.open !== false }, JSON.stringify(rest)).toEqual({ ...want, open: want.open !== false });
    }
  });

  it("every channels serve argv the entry accepts gives commander's options", async () => {
    for (const rest of shapes([["--once", []], ["--db", ["q.db", "serve", "once"]]])) {
      const opts = parseChannelsServe(["channels", "serve", ...rest]);
      expect(opts, JSON.stringify(rest)).toBeDefined();
      const want = await viaCommander(["channels", "serve"], ["channels", "serve", ...rest]);
      expect({ db: opts!.db, once: opts!.once === true }, JSON.stringify(rest)).toEqual({ db: want.db, once: want.once === true });
    }
  });

  it("an argv the entry cannot read as commander does is left to the program", () => {
    // Values that are not a plain word or a decimal port, and anything after or instead of the options.
    for (const rest of [["--port", "+1"], ["--port", "1.5"], ["--port", "0x10"], ["--port", " 1"], ["--port", ""], ["--db", ""], ["--db", "-x"], ["--region", "--db"], ["--db", "q.db", "--"], ["--", "--no-open"], ["extra"], ["--version"], ["-V"], ["-h"]]) {
      expect(parseUi(["ui", ...rest]), JSON.stringify(rest)).toBeUndefined();
    }
    for (const rest of [["--once", "--"], ["--db", ""], ["--db", "-x"], ["--version"], ["-h"], ["x"]]) {
      expect(parseChannelsServe(["channels", "serve", ...rest]), JSON.stringify(rest)).toBeUndefined();
    }
  });
});

describe("a SIGTERM the moment the ready line arrives", () => {
  /** Starts `argv` and sends SIGTERM from the stdout listener that first sees `ready`; resolves when the process has exited. */
  function stopOnReadyLine(argv: string[], env: Record<string, string>, ready: RegExp) {
    const child = spawn(process.execPath, argv, { env, cwd: env.HOME, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let sent = false;
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      if (!sent && ready.test(out)) sent = child.kill("SIGTERM");
    });
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    return new Promise<{ code: number | null; signal: NodeJS.Signals | null; sent: boolean; err: string }>((res) =>
      child.on("close", (code, signal) => res({ code, signal, sent, err })),
    );
  }

  // Three starts per way: with the listeners added after the line, most starts end by the signal even on an idle machine.
  // The 60 s limits are safety nets: each test takes under 1 s alone.
  it("ui, through the entry and the program, closes the server, removes ui.json and exits 0", async () => {
    for (const way of Object.keys(WAYS) as Way[]) {
      const h = homeFor(way);
      for (let i = 0; i < 3; i++) {
        const r = await stopOnReadyLine(WAYS[way](["ui", "--no-open", "--port", String(await freePort())]), envFor(h), /tidegap ui: http/);
        expect({ way, code: r.code, signal: r.signal, sent: r.sent }).toEqual({ way, code: 0, signal: null, sent: true });
        expect(withoutSqliteWarning(r.err)).toBe("");
        expect(existsSync(join(h, ".tidegap", "ui.json"))).toBe(false);
      }
    }
  }, 60_000);

  it("tick --daemon exits 0", async () => {
    const h = homeFor("entry");
    for (let i = 0; i < 3; i++) {
      const r = await stopOnReadyLine([entry, "tick", "--daemon", "--interval", "3600", "--no-notify", "--db", join(h, "q.db")], envFor(h), /tick daemon: every/);
      expect({ code: r.code, signal: r.signal, sent: r.sent }).toEqual({ code: 0, signal: null, sent: true });
    }
  }, 60_000);
});
