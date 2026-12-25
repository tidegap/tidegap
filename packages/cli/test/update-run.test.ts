/**
 * `tidegap update` end to end over a fake world: a temp home, a fake `npm`
 * and `pnpm` (an exec that edits package.json files), a fake service
 * manager, a fake dispatcher (host and kill) and a fake registry. No test
 * spawns a process, signals one or reaches the network.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runUpdate, runUpdateCheck, UPDATE_RUN_FILE, type UpdateContext, type UpdateExec, why } from "../src/update/run.js";
import type { RegistryFetch } from "../src/update/check.js";
import type { UpdateHost } from "../src/update/host.js";
import type { ServiceLaunch } from "../src/update/service-copy.js";
import { stepFor, words } from "../src/update/words.js";

const INSTALLED = "1.0.0";
const LATEST = "1.1.0";
const STARTED = "2026-12-24T11:00:00.000Z";

let root: string;
let home: string;
let tidegapHome: string;
let node: string;
let npmCli: string;
let globalRoot: string;
let db: string;

const pkgJson = (dir: string) => join(dir, "package.json");
const writePkg = (dir: string, version: string) => {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(pkgJson(dir), JSON.stringify({ version }));
  writeFileSync(join(dir, "dist", "index.js"), "");
};
const versionAt = (dir: string) => (JSON.parse(readFileSync(pkgJson(dir), "utf8")) as { version: string }).version;
const cliDir = () => join(globalRoot, "@tidegap", "cli");
const mcpDir = () => join(globalRoot, "@tidegap", "mcp");
const script = () => join(cliDir(), "dist", "index.js");

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(process.env.TIDEGAP_TEST_TMP_ROOT || tmpdir(), "update-run-")));
  home = join(root, "home");
  tidegapHome = join(home, ".tidegap");
  node = join(root, "prefix", "bin", "node");
  npmCli = join(root, "prefix", "bin", "npm");
  globalRoot = join(root, "prefix", "lib", "node_modules");
  db = join(root, "data", "queue.db");
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, "");
  writeFileSync(npmCli, "");
  writePkg(cliDir(), INSTALLED);
  writePkg(join(globalRoot, "@tidegap", "core"), INSTALLED);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface Options {
  latest?: string;
  audit?: number;
  /** The new version's `--version` fails. */
  brokenSelfTest?: boolean;
  listenerLoaded?: boolean;
  taskRunning?: boolean;
  dispatcher?: { pid: number; args: string };
  service?: ServiceLaunch;
  /** Overrides of the context. */
  ctx?: Partial<UpdateContext>;
}

interface World {
  ctx: UpdateContext;
  calls: { cmd: string; args: string[] }[];
  kills: [number, string | number][];
  out: string[];
  err: string[];
  fetches: number;
}

/** The version in a spec (`@tidegap/cli@1.1.0`) or a tarball (`tidegap-cli-1.0.0.tgz`). */
function specVersion(spec: string): { name: "cli" | "mcp" | "core"; version: string } | undefined {
  const m = /(cli|mcp|core)[@-](\d+\.\d+\.\d+)(\.tgz)?$/.exec(spec);
  return m ? { name: m[1] as "cli" | "mcp" | "core", version: m[2]! } : undefined;
}

function world(o: Options = {}): World {
  const latest = o.latest ?? LATEST;
  const w: World = { calls: [], kills: [], out: [], err: [], fetches: 0, ctx: undefined as unknown as UpdateContext };
  const globalInstall = (specs: string[]) => {
    for (const s of specs) {
      const v = specVersion(s);
      if (v?.name === "cli") writePkg(cliDir(), v.version);
      if (v?.name === "mcp") writePkg(mcpDir(), v.version);
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const npm = (args: string[]) => {
    const [a, b] = args;
    if (a === "prefix") return { status: 0, stdout: `${join(root, "prefix")}\n`, stderr: "" };
    if (a === "view") return { status: 0, stdout: `${b === "@tidegap/cli" ? latest : b!.split("@").pop()}\n`, stderr: "" };
    if (a === "pack") {
      const dest = args[args.indexOf("--pack-destination") + 1]!;
      for (const s of args.slice(1).filter((x) => x.startsWith("@"))) writeFileSync(join(dest, `${s.slice(1).replace("/", "-").replace(/@(?=\d)/, "-")}.tgz`), "");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (a === "audit") return { status: o.audit ?? 0, stdout: "", stderr: o.audit ? "1 package has an invalid signature" : "" };
    if (a === "install" && b === "--prefix") return { status: 0, stdout: "", stderr: "" };
    if (a === "install" && b === "-g") return globalInstall(args.slice(2).filter((x) => !x.startsWith("--")));
    return { status: 1, stdout: "", stderr: `unexpected npm ${args.join(" ")}` };
  };
  const exec: UpdateExec = async (cmd, args) => {
    w.calls.push({ cmd, args });
    if (cmd === node && args[0] === npmCli) return npm(args.slice(1));
    if (cmd === "pnpm" && args[0] === "root") return { status: 0, stdout: `${globalRoot}\n`, stderr: "" };
    if (cmd === "pnpm" && args[0] === "add") return globalInstall(args.slice(2).filter((x) => !x.startsWith("--")));
    if (cmd === node && args[1] === "--version") {
      const v = versionAt(join(dirname(args[0]!), ".."));
      return o.brokenSelfTest && v === latest ? { status: 1, stdout: "", stderr: "Cannot find module 'better-sqlite3'" } : { status: 0, stdout: `${v}\n`, stderr: "" };
    }
    if (cmd === node && args[1] === "queue" && args[2] === "add") return { status: 0, stdout: "queued\n", stderr: "" };
    if (cmd === node && args[1] === "queue" && args[2] === "list") return { status: 0, stdout: JSON.stringify({ last_tick_at: null, tasks: [{ id: "t" }] }), stderr: "" };
    if (cmd === "launchctl" && args[0] === "print") return { status: o.listenerLoaded ? 0 : 113, stdout: "", stderr: "" };
    if (cmd === "launchctl" && args[0] === "kickstart") return { status: 0, stdout: "", stderr: "" };
    return { status: null, stdout: "", stderr: "not faked" };
  };
  const fetch: RegistryFetch = async () => {
    w.fetches++;
    return new Response(JSON.stringify({ name: "@tidegap/cli", version: latest }), { status: 200 });
  };
  const host: UpdateHost = {
    taskRunning: () => o.taskRunning === true,
    tickRunning: () => false,
    tickLockStaleMs: 60_000,
    defaultDbPath: () => db,
    reloadPendingFile: "reload-pending",
    dispatcher: () => (o.dispatcher ? { pid: o.dispatcher.pid, started_at: STARTED } : undefined),
    startedAt: (pid) => (pid === o.dispatcher?.pid ? STARTED : undefined),
    args: (pid) => (pid === o.dispatcher?.pid ? o.dispatcher.args : undefined),
  };
  w.ctx = {
    running: INSTALLED,
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    envFile: null,
    home,
    tidegapHome,
    uid: 501,
    argv1: script(),
    execPath: node,
    exec,
    fetch,
    now: () => new Date("2026-12-24T12:00:00.000Z"),
    out: (l) => w.out.push(l),
    err: (l) => w.err.push(l),
    host,
    kill: (pid, sig) => {
      w.kills.push([pid, sig]);
      if (pid !== o.dispatcher?.pid) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    },
    tmpDir: root,
    readService: () => o.service,
    ...o.ctx,
  };
  return w;
}

const installs = (w: World) => w.calls.filter((c) => (c.args[1] === "install" && c.args[2] === "-g") || (c.cmd === "pnpm" && c.args[0] === "add"));
const runFile = () => JSON.parse(readFileSync(join(tidegapHome, UPDATE_RUN_FILE), "utf8")) as { state: string; target: string };

/** A source checkout with a built CLI. */
function sourceCheckout(): string {
  const repo = join(root, "src", "tidegap");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, "pnpm-workspace.yaml"), "");
  writePkg(join(repo, "packages", "cli"), INSTALLED);
  return join(repo, "packages", "cli", "dist", "index.js");
}

describe("tidegap update: npm global", () => {
  it("installs the newer version: backup, staging, audit, install, self-test, then the lines", async () => {
    const w = world();
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(versionAt(cliDir())).toBe(LATEST);
    const npmVerbs = w.calls.filter((c) => c.args[0] === npmCli).map((c) => c.args.slice(1, 3).join(" "));
    expect(npmVerbs).toEqual(["view @tidegap/cli@1.1.0", "pack @tidegap/cli@1.0.0", "install --prefix", "audit signatures", "install -g"]);
    expect(installs(w)[0]!.args).toContain("@tidegap/cli@1.1.0");
    expect(w.out.filter((l) => l === words.installed(LATEST, "@tidegap/cli"))).toHaveLength(1);
    expect(w.out).toContain(words.tickNext);
    expect(runFile()).toMatchObject({ state: "done", target: LATEST });
    expect(existsSync(join(tidegapHome, "update-backup", "tidegap-cli-1.0.0.tgz"))).toBe(true);
    expect(w.fetches).toBe(1);
  });

  it("with @tidegap/mcp installed: both packed, staged and installed at the exact version", async () => {
    writePkg(mcpDir(), INSTALLED);
    const w = world();
    expect(await runUpdate(w.ctx)).toBe(0);
    const install = installs(w)[0]!.args;
    expect(install).toContain("@tidegap/cli@1.1.0");
    expect(install).toContain("@tidegap/mcp@1.1.0");
    expect(versionAt(mcpDir())).toBe(LATEST);
    expect(w.calls.find((c) => c.args[1] === "pack")!.args).toContain("@tidegap/mcp@1.0.0");
    expect(w.calls.find((c) => c.args[2] === "--prefix")!.args).toContain("@tidegap/mcp@1.1.0");
    expect(w.out).toContain(words.mcpRestart);
  });

  it("a staging audit failure installs nothing", async () => {
    const w = world({ audit: 1 });
    expect(await runUpdate(w.ctx)).toBe(1);
    expect(installs(w)).toHaveLength(0);
    expect(versionAt(cliDir())).toBe(INSTALLED);
    expect(w.err.at(-1)).toBe(words.auditFailed("1 package has an invalid signature"));
    expect(runFile().state).toBe("failed");
  });

  it("a failed self-test reinstalls the packed old version with the network off", async () => {
    const w = world({ brokenSelfTest: true });
    expect(await runUpdate(w.ctx)).toBe(1);
    const [first, rollback] = installs(w);
    expect(first!.args).toContain("@tidegap/cli@1.1.0");
    expect(rollback!.args).toContain("--offline");
    expect(rollback!.args).toContain(join(tidegapHome, "update-backup", "tidegap-cli-1.0.0.tgz"));
    expect(versionAt(cliDir())).toBe(INSTALLED);
    expect(w.err).toContain(words.rolledBack(INSTALLED));
    expect(runFile().state).toBe("rolled_back");
  });

  it("a running task refuses: nothing asked, installed or written", async () => {
    const w = world({ taskRunning: true });
    expect(await runUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.taskRunning]);
    expect(w.calls).toHaveLength(0);
    expect(w.fetches).toBe(0);
    expect(versionAt(cliDir())).toBe(INSTALLED);
    for (const f of [UPDATE_RUN_FILE, "update-check.json", "update-backup", "update.lock"]) expect(existsSync(join(tidegapHome, f))).toBe(false);
  });

  it("a target lower than the installed version installs nothing", async () => {
    const w = world({ latest: "0.9.0" });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(installs(w)).toHaveLength(0);
    expect(w.out).toEqual([words.notNewer(INSTALLED, "0.9.0")]);
    expect(existsSync(join(tidegapHome, UPDATE_RUN_FILE))).toBe(false);
  });

  it("with the check off, npm itself tells the target and the registry is not fetched", async () => {
    const w = world({ ctx: { env: { PATH: "/usr/bin", TIDEGAP_UPDATE_CHECK: "off" } } });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(w.fetches).toBe(0);
    expect(w.calls[0]!.args.slice(1)).toEqual(["view", "@tidegap/cli", "version"]);
    expect(versionAt(cliDir())).toBe(LATEST);
  });

  it("a second update while one runs is refused", async () => {
    mkdirSync(tidegapHome, { recursive: true });
    writeFileSync(join(tidegapHome, "update.lock"), JSON.stringify({ pid: process.pid, at: Date.now() }));
    const w = world();
    expect(await runUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.updateBusy]);
    expect(installs(w)).toHaveLength(0);
  });
});

describe("tidegap update: the services (KTD9)", () => {
  it("the listener is restarted when it is loaded", async () => {
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(home, "Library", "LaunchAgents", "com.tidegap.channels.plist"), "");
    const w = world({ listenerLoaded: true });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(w.calls.find((c) => c.cmd === "launchctl" && c.args[0] === "kickstart")!.args).toEqual(["kickstart", "-k", "gui/501/com.tidegap.channels"]);
    expect(w.out).toContain(words.listenerRestarted);
  });

  it("an unloaded listener is left alone", async () => {
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(home, "Library", "LaunchAgents", "com.tidegap.channels.plist"), "");
    const w = world({ listenerLoaded: false });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(w.calls.some((c) => c.args[0] === "kickstart")).toBe(false);
  });

  it("a vetted dispatcher pid gets SIGTERM after the install, while the tick lock is held", async () => {
    let tickLockHeld = false;
    const w = world({ dispatcher: { pid: 4242, args: `${node} ${script()} tick --daemon --db ${db}` } });
    const kill = w.ctx.kill!;
    w.ctx.kill = (pid, sig) => {
      if (sig === "SIGTERM") tickLockHeld = existsSync(`${db}.tick.lock`);
      kill(pid, sig);
    };
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(w.kills).toContainEqual([4242, "SIGTERM"]);
    expect(tickLockHeld).toBe(true);
    expect(w.out).toContain(words.dispatcherStopped(4242));
  });

  it("an unvetted dispatcher (another ledger) is named, never signalled", async () => {
    const w = world({ dispatcher: { pid: 4242, args: `${node} ${script()} tick --daemon --db /elsewhere.db` } });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(w.kills.filter(([, s]) => s !== 0)).toEqual([]);
    expect(w.out).toContain(words.dispatcherOld(4242));
  });
});

describe("tidegap update: the service copy", () => {
  it("the service copy differs: both named, and the service's copy is the one updated", async () => {
    const running = sourceCheckout();
    const w = world({ ctx: { argv1: running }, service: { unit: "launchd", node, script: script(), db } });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(w.out[0]).toBe(words.copies(words.copyLine("source", running), words.copyLine("npm-global", script())));
    expect(versionAt(cliDir())).toBe(LATEST);
    expect(installs(w)[0]!.cmd).toBe(node);
  });

  it("a service copy tidegap update cannot install: both named, refused with its command", async () => {
    const service = sourceCheckout();
    const w = world({ service: { unit: "launchd", node, script: service, db } });
    expect(await runUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.serviceRefused(words.copyLine("source", service), stepFor("source"))]);
    expect(w.calls).toHaveLength(0);
    expect(versionAt(cliDir())).toBe(INSTALLED);
  });
});

describe("tidegap update: pnpm global", () => {
  it("installs with pnpm add -g", async () => {
    globalRoot = join(root, "pnpm", "global", "5", "node_modules");
    writePkg(cliDir(), INSTALLED);
    const w = world({ ctx: { argv1: script(), env: { PATH: "/usr/bin", PNPM_HOME: join(root, "pnpm") } } });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(installs(w)[0]).toEqual({ cmd: "pnpm", args: ["add", "-g", "@tidegap/cli@1.1.0"] });
    expect(versionAt(cliDir())).toBe(LATEST);
  });
});

describe("tidegap update: the kinds that only print", () => {
  const printed = async (argv1: string, expected: string) => {
    const w = world({ ctx: { argv1 } });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(w.out).toEqual([expected, ...words.hints]);
    return w;
  };

  it("npx: printed with the plugin and Python hints, exit 0, no process spawned", async () => {
    const w = await printed(join(root, ".npm", "_npx", "a1b2", "node_modules", "@tidegap", "cli", "dist", "index.js"), words.npx);
    expect(w.calls).toHaveLength(0);
  });

  it("a source checkout: printed, no process spawned", async () => {
    const path = sourceCheckout();
    const w = await printed(path, words.source(path));
    expect(w.calls).toHaveLength(0);
  });

  it("unknown (a bun global): printed; the one command run is npm's read-only prefix lookup", async () => {
    const path = join(root, ".bun", "install", "global", "node_modules", "@tidegap", "cli", "dist", "index.js");
    const w = await printed(path, words.unknown(path));
    expect(w.calls.map((c) => c.args.slice(1).join(" "))).toEqual(["prefix -g"]);
  });

  it("a relative or empty script path reads unknown and spawns nothing", async () => {
    for (const argv1 of ["", "dist/index.js"]) {
      const w = world({ ctx: { argv1, realpath: (p) => p } });
      expect(await runUpdate(w.ctx)).toBe(0);
      expect(w.calls).toHaveLength(0);
    }
  });

  it("the runtime folder prints its step behind the U8 seam; the seam replaces it", async () => {
    const path = join(tidegapHome, "runtime", "cli", "node_modules", "@tidegap", "cli", "dist", "index.js");
    const w = await printed(path, words.runtime(path));
    expect(w.calls).toHaveLength(0);
    const seen: string[] = [];
    const v = world({ ctx: { argv1: path, updateRuntime: async (copy) => (seen.push(copy.kind), 7) } });
    expect(await runUpdate(v.ctx)).toBe(7);
    expect(seen).toEqual(["runtime"]);
  });
});

describe("tidegap update --check", () => {
  it("asks now even on a fresh cache and prints the step for this copy", async () => {
    const w = world();
    expect(await runUpdateCheck(w.ctx)).toBe(0);
    expect(await runUpdateCheck(w.ctx)).toBe(0);
    expect(w.fetches).toBe(2);
    expect(w.out[0]).toBe(words.newer(LATEST, INSTALLED, "Run tidegap update."));
    expect(w.calls).toHaveLength(0);
  });

  it("off: says so and asks nothing", async () => {
    const w = world({ ctx: { env: { DO_NOT_TRACK: "1" } } });
    expect(await runUpdateCheck(w.ctx)).toBe(0);
    expect(w.out).toEqual([words.checkOff]);
    expect(w.fetches).toBe(0);
  });

  it("current: says so", async () => {
    const w = world({ latest: INSTALLED });
    expect(await runUpdateCheck(w.ctx)).toBe(0);
    expect(w.out).toEqual([words.current(INSTALLED)]);
  });
});


describe("tidegap update: why a command failed", () => {
  it("names npm's cause line, never its code or log path line", () => {
    const stderr = [
      "npm error code E404",
      "npm error 404 Not Found - GET http://127.0.0.1:1/@tidegap%2fcli - not found",
      "npm error 404",
      "npm error A complete log of this run can be found in: /x/_logs/debug-0.log",
    ].join("\n");
    expect(why({ status: 1, stdout: "", stderr })).toBe("npm error 404 Not Found - GET http://127.0.0.1:1/@tidegap%2fcli - not found");
    const audit = "npm error found no dependencies to audit that were installed from a supported registry\nnpm error A complete log of this run can be found in: /x.log\n";
    expect(why({ status: 1, stdout: "", stderr: audit })).toBe("npm error found no dependencies to audit that were installed from a supported registry");
    expect(why({ status: 1, stdout: "", stderr: "pnpm: no such package\n" })).toBe("pnpm: no such package");
    expect(why({ status: null, stdout: "", stderr: "" })).toBe("did not run");
  });
});
