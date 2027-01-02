/**
 * `tidegap update` for the runtime folder (KTD7) over a fake world: a temp
 * home with a runtime folder, a fake `npm` (an exec that writes the staged
 * packages), a fake `launchctl` and a fake registry. No test spawns a
 * process, signals one, reaches the network or writes outside its temp root.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { tryFileLock } from "../src/atomic-file.js";
import type { RegistryFetch } from "../src/update/check.js";
import type { UpdateHost } from "../src/update/host.js";
import { runUpdate, UPDATE_RUN_FILE, type UpdateContext, type UpdateExec } from "../src/update/run.js";
import { runRuntimeCommand, runtimeUpdate, runtimeRollback, SWAP_JOURNAL, type SwapPoint } from "../src/update/runtime-swap.js";
import { words } from "../src/update/words.js";
import type { LiveWork } from "../src/run/live-work.js";
import { holdWork } from "../src/run/work-hold.js";

const INSTALLED = "1.0.0";
const LATEST = "1.1.0";
const ANTHROPIC = "@anthropic-ai/sdk";
const OPENAI = "openai";
/** The record of the new release (KTD8). */
const TESTED = { [ANTHROPIC]: "0.137.0", [OPENAI]: "7.80.0" };
const PEERS = { [ANTHROPIC]: ">=0.32.0", [OPENAI]: ">=4.70.0" };

let root: string;
let home: string;
let tidegapHome: string;
let runtime: string;
let node: string;
let npmCli: string;
let db: string;

const cur = () => join(runtime, "cli");
const prev = () => join(runtime, "cli.prev");
const fresh = () => join(runtime, "cli.new");
const entry = (dir: string) => join(dir, "dist", "index.js");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
const versionAt = (dir: string) => readJson(join(dir, "package.json")).version as string;

/** One copy of the CLI as npm lays it out, with its core and the given SDKs. */
function writeCli(dir: string, version: string, sdks: Record<string, string> = {}, extra: Record<string, unknown> = {}): void {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version, peerDependencies: PEERS, tidegap: { testedSdks: TESTED }, ...extra }));
  writeFileSync(entry(dir), "");
  const core = join(dir, "node_modules", "@tidegap", "core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), JSON.stringify({ version }));
  for (const [name, v] of Object.entries(sdks)) writeSdk(join(dir, "node_modules", name), v);
}
function writeSdk(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
}

/** A folder outside the staging folder (a link's target). */
function outside(): string {
  const dir = join(root, "outside-sqlite");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** `runtime/cli` is one whole version: its package, entry and core all at `version`, no `cli.new`, no journal. */
function expectWhole(version: string): void {
  expect(versionAt(cur())).toBe(version);
  expect(existsSync(entry(cur()))).toBe(true);
  expect(versionAt(join(cur(), "node_modules", "@tidegap", "core"))).toBe(version);
  expect(existsSync(fresh())).toBe(false);
  expect(existsSync(join(runtime, SWAP_JOURNAL))).toBe(false);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(process.env.TIDEGAP_TEST_TMP_ROOT || tmpdir(), "update-runtime-")));
  home = join(root, "home");
  tidegapHome = join(home, ".tidegap");
  runtime = join(tidegapHome, "runtime");
  node = join(root, "prefix", "bin", "node");
  npmCli = join(root, "prefix", "bin", "npm");
  db = join(root, "data", "queue.db");
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, "");
  writeFileSync(npmCli, "");
  writeCli(cur(), INSTALLED);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

/** What the host says while a task runs. */
const TASK_RUNS: LiveWork = { why: "runs", ids: ["t-1"] };

interface Options {
  latest?: string;
  audit?: number;
  /** The staged CLI has no SQLite backend for the pinned node: `queue add` fails (AE5). */
  brokenTarball?: boolean;
  /** The swapped-in `runtime/cli` does not start (the post-check). */
  brokenPostCheck?: boolean;
  /** The new release has no tidegap.testedSdks field. */
  noRecord?: boolean;
  /** Importing a kept SDK from the new folder fails. */
  sdkImportFails?: boolean;
  /** `npm rebuild` exits 1 as npm does when better-sqlite3 does not compile; with a binary, the module keeps one. */
  rebuildFails?: "no-binary" | "with-binary" | "no-package";
  /** The staged better-sqlite3 folder, or its `build` folder, is a link to a folder outside the staging folder. */
  sqliteLink?: "module" | "build";
  taskRunning?: boolean;
  /** The host's tick test reads the real tick lock. */
  tickLockSeen?: boolean;
  listenerLoaded?: boolean;
  /** Runs inside the self-test (`queue add`), before the swap. */
  duringSelfTest?: () => void;
  /** Runs inside the post-check (`--version` of the swapped-in `runtime/cli`). */
  duringPostCheck?: () => void;
  ctx?: Partial<UpdateContext>;
}

interface World {
  ctx: UpdateContext;
  calls: { cmd: string; args: string[]; cwd?: string }[];
  out: string[];
  err: string[];
}

function world(o: Options = {}): World {
  const latest = o.latest ?? LATEST;
  const w: World = { calls: [], out: [], err: [], ctx: undefined as unknown as UpdateContext };
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const stageInstall = (stage: string, specs: string[]) => {
    for (const spec of specs) {
      const at = spec.lastIndexOf("@");
      const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
      const modules = join(stage, "node_modules");
      if (name === "@tidegap/cli") {
        mkdirSync(join(modules, "@tidegap", "cli", "dist"), { recursive: true });
        writeFileSync(
          join(modules, "@tidegap", "cli", "package.json"),
          JSON.stringify({ version, peerDependencies: PEERS, ...(o.noRecord ? {} : { tidegap: { testedSdks: TESTED } }), ...(o.brokenTarball ? { broken: true } : {}) }),
        );
        writeFileSync(entry(join(modules, "@tidegap", "cli")), "");
        writeSdk(join(modules, "@tidegap", "core"), version);
        writeSdk(join(modules, "undici"), "7.30.5");
        const sqlite = o.sqliteLink === "module" ? outside() : join(modules, "better-sqlite3");
        writeSdk(sqlite, "11.10.0");
        if (o.sqliteLink === "module") symlinkSync(sqlite, join(modules, "better-sqlite3"));
        if (o.sqliteLink === "build") {
          writeFileSync(join(outside(), "kept"), "");
          symlinkSync(outside(), join(sqlite, "build"));
        }
        else mkdirSync(join(sqlite, "build", "Release"), { recursive: true });
        if (o.rebuildFails === "with-binary") writeFileSync(join(sqlite, "build", "Release", "better_sqlite3.node"), "");
        mkdirSync(join(modules, ".bin"), { recursive: true });
        writeFileSync(join(modules, ".package-lock.json"), "{}");
      } else writeSdk(join(modules, name), version);
    }
    return ok();
  };
  const npm = (args: string[]) => {
    const [a, b] = args;
    if (a === "view") return ok(`${b === "@tidegap/cli" ? latest : b!.split("@").pop()}\n`);
    if (a === "install" && b === "--prefix") return stageInstall(args[2]!, args.slice(3).filter((x) => !x.startsWith("--")));
    if (a === "audit") return { status: o.audit ?? 0, stdout: o.audit ? "" : "audited 9 packages in 1s\n\n9 packages have verified registry signatures\n", stderr: o.audit ? "1 package has an invalid signature" : "" };
    if (a === "rebuild") {
      if (!o.rebuildFails) return ok();
      if (o.rebuildFails === "no-package") return { status: 1, stdout: "", stderr: `npm error code ENOENT\nnpm error enoent Could not read ${join(args[2]!, "package.json")}\n` };
      const path = join(args[2]!, "node_modules", "better-sqlite3");
      return { status: 1, stdout: "", stderr: `npm error code 1\nnpm error path ${path}\nnpm error command failed\n` };
    }
    return { status: 1, stdout: "", stderr: `unexpected npm ${args.join(" ")}` };
  };
  const exec: UpdateExec = async (cmd, args, opts) => {
    w.calls.push({ cmd, args, ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
    if (cmd === node && args[0] === npmCli) return npm(args.slice(1));
    if (cmd === node && args[1] === "--version") {
      const dir = join(dirname(args[0]!), "..");
      if (!existsSync(join(dir, "package.json"))) return { status: 1, stdout: "", stderr: "Cannot find module" };
      if (dir === cur() && existsSync(join(runtime, SWAP_JOURNAL))) o.duringPostCheck?.();
      const v = versionAt(dir);
      if (o.brokenPostCheck && dir === cur() && v === latest) return { status: 1, stdout: "", stderr: "SyntaxError" };
      return ok(`${v}\n`);
    }
    if (cmd === node && args[1] === "queue" && args[2] === "add") {
      o.duringSelfTest?.();
      const broken = readJson(join(dirname(args[0]!), "..", "package.json")).broken === true;
      return broken ? { status: 1, stdout: "", stderr: "Cannot find module 'better-sqlite3'" } : ok("queued\n");
    }
    if (cmd === node && args[1] === "queue" && args[2] === "list") return ok(JSON.stringify({ tasks: [{ id: "t" }] }));
    if (cmd === node && args[0] === "--input-type=module") {
      const found = existsSync(join(opts!.cwd!, "node_modules", args[3]!, "package.json"));
      return found && !o.sdkImportFails ? ok() : { status: 1, stdout: "", stderr: `Cannot find package '${args[3]}'` };
    }
    if (cmd === "launchctl" && args[0] === "print") return { status: o.listenerLoaded ? 0 : 113, stdout: "", stderr: "" };
    if (cmd === "launchctl" && args[0] === "kickstart") return ok();
    return { status: null, stdout: "", stderr: "not faked" };
  };
  const fetch: RegistryFetch = async () => new Response(JSON.stringify({ name: "@tidegap/cli", version: latest }), { status: 200 });
  const host: UpdateHost = {
    liveWork: () => (o.taskRunning ? TASK_RUNS : o.tickLockSeen && existsSync(`${db}.tick.lock`) ? { why: "tick" } : undefined),
    holdWork: (path) => (o.taskRunning ? TASK_RUNS : holdWork(path, "update")),
    defaultDbPath: () => db,
    reloadPendingFile: "reload-pending",
    dispatcher: () => undefined,
    startedAt: () => undefined,
    args: () => undefined,
  };
  w.ctx = {
    running: INSTALLED,
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    envFile: null,
    home,
    tidegapHome,
    uid: 501,
    argv1: entry(cur()),
    execPath: node,
    exec,
    fetch,
    now: () => new Date("2026-12-24T12:00:00.000Z"),
    out: (l) => w.out.push(l),
    err: (l) => w.err.push(l),
    host,
    kill: () => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    },
    tmpDir: root,
    readService: () => ({ unit: join(home, "Library", "LaunchAgents", "com.tidegap.tick.plist"), node, script: entry(cur()), db }),
    updateRuntime: runtimeUpdate,
    ...o.ctx,
  };
  return w;
}

/** The world's `node <runtime/cli> --version`. */
async function prints(w: World): Promise<string> {
  return (await w.ctx.exec!(node, [entry(cur()), "--version"])).stdout.trim();
}
const npmVerbs = (w: World) => w.calls.filter((c) => c.args[0] === npmCli).map((c) => c.args.slice(1, 3).join(" "));
const stagedSpecs = (w: World) => w.calls.filter((c) => c.args[1] === "install" && c.args[2] === "--prefix").flatMap((c) => c.args.slice(4).filter((x) => !x.startsWith("--")));
const runFile = () => readJson(join(tidegapHome, UPDATE_RUN_FILE)) as { state: string; target: string; step: string };
const crashAt = (point: SwapPoint) => (p: SwapPoint) => {
  if (p === point) throw new Error(`crash at ${point}`);
};

describe("tidegap update: the runtime folder", () => {
  it("updates: staging, audit, rebuild, self-test, swap by rename, post-check, then the services", async () => {
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(home, "Library", "LaunchAgents", "com.tidegap.channels.plist"), "");
    const w = world({ listenerLoaded: true });
    expect(await runUpdate(w.ctx)).toBe(0);
    expectWhole(LATEST);
    expect(versionAt(prev())).toBe(INSTALLED);
    expect(npmVerbs(w)).toEqual(["view @tidegap/cli@1.1.0", "install --prefix", "audit signatures", "rebuild --prefix"]);
    expect(stagedSpecs(w)).toEqual(["@tidegap/cli@1.1.0"]);
    // The layout: the staged dependencies sit in the new folder's node_modules.
    expect(versionAt(join(cur(), "node_modules", "undici"))).toBe("7.30.5");
    expect(existsSync(join(runtime, "cli.stage"))).toBe(false);
    expect(w.calls.filter((c) => c.cmd === "launchctl").map((c) => c.args.join(" "))).toEqual([
      "print gui/501/com.tidegap.channels",
      "kickstart -k gui/501/com.tidegap.channels",
    ]);
    expect(w.out).toEqual(expect.arrayContaining([words.runtimeUpdated(LATEST, INSTALLED), words.tickNext, words.listenerRestarted]));
    expect(w.out.filter((l) => l === words.runtimeUpdated(LATEST, INSTALLED))).toHaveLength(1);
    expect(runFile()).toMatchObject({ state: "done", target: LATEST });
    expect(await prints(w)).toBe(LATEST);
  });

  it("a running task refuses: nothing asked, staged, swapped or written", async () => {
    const w = world({ taskRunning: true });
    expect(await runUpdate(w.ctx)).toBe(1);
    expect(w.err).toEqual([words.liveWork(TASK_RUNS)]);
    expect(w.calls).toHaveLength(0);
    expectWhole(INSTALLED);
    for (const f of [UPDATE_RUN_FILE, "update-check.json", "update.lock"]) expect(existsSync(join(tidegapHome, f))).toBe(false);
    for (const f of ["cli.prev", "cli.new", "cli.stage", SWAP_JOURNAL]) expect(existsSync(join(runtime, f))).toBe(false);
  });

  it("a held tick lock refuses before anything is staged", async () => {
    mkdirSync(dirname(db), { recursive: true });
    const tick = tryFileLock(`${db}.tick`, 60_000)!;
    try {
      const w = world({ tickLockSeen: true });
      expect(await runUpdate(w.ctx)).toBe(1);
      expect(w.err).toEqual([words.liveWork({ why: "tick" })]);
      expect(w.calls).toHaveLength(0);
      expectWhole(INSTALLED);
    } finally {
      tick.release();
    }
  });

  it("a tick lock taken during the build refuses the swap: cli.new removed, cli unchanged", async () => {
    mkdirSync(dirname(db), { recursive: true });
    let tick = undefined as ReturnType<typeof tryFileLock>;
    const w = world({ duringSelfTest: () => (tick = tryFileLock(`${db}.tick`, 60_000)) });
    try {
      expect(await runUpdate(w.ctx)).toBe(1);
      expect(w.err.at(-1)).toBe(words.liveWork({ why: "tick" }));
      expectWhole(INSTALLED);
      expect(existsSync(prev())).toBe(false);
      expect(runFile().state).toBe("failed");
    } finally {
      tick?.release();
    }
  });

  it("the tick lock is touched while a long swap holds it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const lock = `${db}.tick.lock`;
    const mtimes: number[] = [];
    const w = world({
      duringPostCheck: () => {
        const old = new Date(Date.now() - 50_000);
        utimesSync(lock, old, old);
        mtimes.push(statSync(lock).mtimeMs);
        vi.advanceTimersByTime(10_000);
        mtimes.push(statSync(lock).mtimeMs);
      },
    });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(mtimes).toHaveLength(2);
    expect(mtimes[1]! - mtimes[0]!).toBeGreaterThan(40_000);
    expect(existsSync(lock)).toBe(false);
  });

  it("a broken tarball (no SQLite backend for the pinned node) is not swapped in; the old version prints (AE5)", async () => {
    const w = world({ brokenTarball: true });
    expect(await runUpdate(w.ctx)).toBe(1);
    expectWhole(INSTALLED);
    expect(existsSync(prev())).toBe(false);
    expect(w.err).toContain(words.selfTestFailed("queue add", "Cannot find module 'better-sqlite3'"));
    expect(w.err.at(-1)).toBe(words.runtimeKept(INSTALLED));
    expect(runFile().state).toBe("rolled_back");
    expect(await prints(w)).toBe(INSTALLED);
  });

  it("a failed rebuild with a passing self-test: exit 0, no failure line, one calm line, no build leftover", async () => {
    const w = world({ rebuildFails: "no-binary" });
    expect(await runUpdate(w.ctx)).toBe(0);
    expectWhole(LATEST);
    const lines = [...w.out, ...w.err];
    expect(lines.filter((l) => /failure|failed|cli\.stage/.test(l))).toEqual([]);
    expect(w.err).toEqual([]);
    expect(w.out.slice(0, 2)).toEqual([words.runtimeUpdated(LATEST, INSTALLED), words.sqliteBuiltIn]);
    expect(existsSync(join(cur(), "node_modules", "better-sqlite3", "package.json"))).toBe(true);
    expect(existsSync(join(cur(), "node_modules", "better-sqlite3", "build"))).toBe(false);
  });

  it("a failed rebuild of a module with a binary keeps its build folder and says nothing", async () => {
    const w = world({ rebuildFails: "with-binary" });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(existsSync(join(cur(), "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node"))).toBe(true);
    expect(w.out).not.toContain(words.sqliteBuiltIn);
    expect([...w.out, ...w.err].filter((l) => /rebuild|cli\.stage/.test(l))).toEqual([]);
  });

  it.each(["module", "build"] as const)("a failed rebuild never removes through a link (%s): the folder outside the staging folder stays", async (sqliteLink) => {
    const w = world({ rebuildFails: "no-binary", sqliteLink });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(existsSync(join(outside(), sqliteLink === "module" ? join("build", "Release") : "kept"))).toBe(true);
    expect(w.out.includes(words.sqliteBuiltIn)).toBe(sqliteLink === "build");
  });

  it("a failed rebuild with a failing self-test: the failure names the rebuild's cause", async () => {
    const w = world({ rebuildFails: "no-binary", brokenTarball: true });
    expect(await runUpdate(w.ctx)).toBe(1);
    expectWhole(INSTALLED);
    expect(w.err).toEqual([words.selfTestFailed("queue add", "Cannot find module 'better-sqlite3'"), words.rebuildPackage("better-sqlite3"), words.runtimeKept(INSTALLED)]);
    expect(w.err.filter((l) => l.includes("cli.stage"))).toEqual([]);
  });

  it("a failed rebuild that names no package: the failure gives npm's line without the staging path", async () => {
    const w = world({ rebuildFails: "no-package", brokenTarball: true });
    expect(await runUpdate(w.ctx)).toBe(1);
    expect(w.err[1]).toBe(words.rebuildFailed(`npm error enoent Could not read ${join("the staging folder", "package.json")}`));
    expect(w.err.filter((l) => l.includes("cli.stage"))).toEqual([]);
  });

  it("a staging audit exit 1 swaps nothing", async () => {
    const w = world({ audit: 1 });
    expect(await runUpdate(w.ctx)).toBe(1);
    expectWhole(INSTALLED);
    expect(existsSync(prev())).toBe(false);
    expect(npmVerbs(w)).not.toContain("rebuild --prefix");
    expect(w.err.at(-1)).toBe(words.auditFailed("1 package has an invalid signature"));
    expect(runFile().state).toBe("failed");
  });

  it("an SDK the old runtime has is reinstalled at the version the new release records; an absent one is not installed (AE6)", async () => {
    writeSdk(join(cur(), "node_modules", ANTHROPIC), "0.100.0");
    const w = world();
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(stagedSpecs(w)).toEqual(["@tidegap/cli@1.1.0", `${ANTHROPIC}@0.137.0`]);
    expect(versionAt(join(cur(), "node_modules", ANTHROPIC))).toBe("0.137.0");
    expect(existsSync(join(cur(), "node_modules", OPENAI))).toBe(false);
    // R11: the kept SDK imports from the new folder with the service's node, before the swap.
    const imports = w.calls.filter((c) => c.args[0] === "--input-type=module");
    expect(imports.map((c) => [c.cmd, c.args[3], c.cwd])).toEqual([[node, ANTHROPIC, fresh()]]);
  });

  it("with no SDK in the old runtime, none is installed", async () => {
    const w = world();
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(stagedSpecs(w)).toEqual(["@tidegap/cli@1.1.0"]);
    expect(existsSync(join(cur(), "node_modules", ANTHROPIC))).toBe(false);
    expect(existsSync(join(cur(), "node_modules", OPENAI))).toBe(false);
  });

  it("a kept SDK that fails to import from the new folder is not swapped in (R11)", async () => {
    writeSdk(join(cur(), "node_modules", OPENAI), "7.0.0");
    const w = world({ sdkImportFails: true });
    expect(await runUpdate(w.ctx)).toBe(1);
    expectWhole(INSTALLED);
    expect(w.err).toContain(words.sdkFailed(OPENAI, `Cannot find package '${OPENAI}'`));
    expect(w.err.at(-1)).toBe(words.runtimeKept(INSTALLED));
  });

  it("a swapped-in version that does not start is swapped back", async () => {
    const w = world({ brokenPostCheck: true });
    expect(await runUpdate(w.ctx)).toBe(1);
    expectWhole(INSTALLED);
    expect(existsSync(prev())).toBe(false);
    expect(w.err.at(-1)).toBe(words.swappedBack(INSTALLED));
    expect(runFile().state).toBe("rolled_back");
  });

  it("a leftover cli.new and staging folder are removed", async () => {
    writeCli(fresh(), "0.9.0");
    mkdirSync(join(runtime, "cli.stage", "node_modules"), { recursive: true });
    const w = world({ latest: INSTALLED });
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(w.out).toEqual([words.notNewer(INSTALLED, INSTALLED)]);
    expectWhole(INSTALLED);
    expect(existsSync(join(runtime, "cli.stage"))).toBe(false);
  });

  it("a second update replaces cli.prev", async () => {
    expect(await runUpdate(world().ctx)).toBe(0);
    expect(versionAt(prev())).toBe(INSTALLED);
    expect(await runUpdate(world({ latest: "1.2.0" }).ctx)).toBe(0);
    expectWhole("1.2.0");
    expect(versionAt(prev())).toBe(LATEST);
  });

  it("--rollback swaps cli.prev back in, and again", async () => {
    expect(await runUpdate(world().ctx)).toBe(0);
    const w = world();
    expect(await runRuntimeCommand(w.ctx, "rollback")).toBe(0);
    expectWhole(INSTALLED);
    expect(versionAt(prev())).toBe(LATEST);
    expect(w.out[0]).toBe(words.rolledBackRuntime(INSTALLED, LATEST));
    expect(w.out.filter((l) => l === words.rolledBackRuntime(INSTALLED, LATEST))).toHaveLength(1);
    expect(await prints(w)).toBe(INSTALLED);
    expect(await runRuntimeCommand(world().ctx, "rollback")).toBe(0);
    expectWhole(LATEST);
    expect(versionAt(prev())).toBe(INSTALLED);
  });

  it("--rollback with no cli.prev changes nothing; a running task refuses it", async () => {
    const w = world();
    expect(await runRuntimeCommand(w.ctx, "rollback")).toBe(1);
    expect(w.err).toEqual([words.noPrevious]);
    expect(await runUpdate(world().ctx)).toBe(0);
    const busy = world({ taskRunning: true });
    expect(await runRuntimeCommand(busy.ctx, "rollback")).toBe(1);
    expect(busy.err).toEqual([words.liveWork(TASK_RUNS)]);
    expectWhole(LATEST);
  });

  it("--rollback is refused when the services do not run the runtime folder", async () => {
    const other = join(root, "prefix", "lib", "node_modules", "@tidegap", "cli");
    writeCli(other, INSTALLED);
    const w = world({ ctx: { readService: () => ({ unit: "u", node, script: entry(other), db }), argv1: entry(other) } });
    expect(await runRuntimeCommand(w.ctx, "rollback")).toBe(1);
    expect(w.err[0]).toMatch(/^--rollback and --repair work on the runtime folder/);
  });

  it("the reload marker stays and is named", async () => {
    mkdirSync(tidegapHome, { recursive: true });
    writeFileSync(join(tidegapHome, "reload-pending"), "");
    const w = world();
    expect(await runUpdate(w.ctx)).toBe(0);
    expect(existsSync(join(tidegapHome, "reload-pending"))).toBe(true);
    expect(w.out).toContain(words.reloadPending);
  });

  it("--repair with nothing to repair says so and changes nothing", async () => {
    const w = world();
    expect(await runRuntimeCommand(w.ctx, "repair")).toBe(0);
    expect(w.out).toEqual([words.nothingToRepair(INSTALLED)]);
    expect(w.calls.filter((c) => c.args[0] === npmCli)).toHaveLength(0);
    expectWhole(INSTALLED);
  });
});

/**
 * Every crash point of the update swap. A thrown hook stands for the crash;
 * the files stay as the crash left them. `--repair` leaves one whole
 * version: the old one until `cli` holds the new one; the next update ends
 * on the new one either way.
 */
describe("tidegap update: a crash during the runtime swap", () => {
  const points: [SwapPoint, string][] = [
    ["before-journal", INSTALLED],
    ["after-journal", INSTALLED],
    ["after-first-rename", INSTALLED],
    ["after-second-rename", LATEST],
    ["before-journal-removed", LATEST],
  ];

  const crash = async (point: SwapPoint) => {
    const w = world({ ctx: { updateRuntime: (copy, c, d) => runtimeUpdate(copy, c, d, crashAt(point)) } });
    await expect(runUpdate(w.ctx)).rejects.toThrow(`crash at ${point}`);
  };

  for (const [point, repaired] of points) {
    it(`${point}: --repair leaves ${repaired} whole`, async () => {
      await crash(point);
      const w = world();
      expect(await runRuntimeCommand(w.ctx, "repair")).toBe(0);
      expectWhole(repaired);
      expect(await prints(w)).toBe(repaired);
    });

    it(`${point}: the next update repairs, then ends on ${LATEST}`, async () => {
      await crash(point);
      const w = world();
      expect(await runUpdate(w.ctx)).toBe(0);
      expectWhole(LATEST);
      expect(await prints(w)).toBe(LATEST);
    });
  }

  it("the journal is on disk before the first rename of the update and of the rollback", async () => {
    const seen: [SwapPoint, boolean, boolean][] = [];
    const record = (p: SwapPoint) => {
      if (p === "after-journal") seen.push([p, existsSync(join(runtime, SWAP_JOURNAL)), existsSync(cur())]);
    };
    const w = world({ ctx: { updateRuntime: (copy, c, d) => runtimeUpdate(copy, c, d, record) } });
    expect(await runUpdate(w.ctx)).toBe(0);
    const { resolveContext } = await import("../src/update/run.js");
    const service = { kind: "runtime" as const, path: entry(cur()), node };
    expect(await runtimeRollback(service, resolveContext(world().ctx), db, record)).toBe(0);
    // At "after-journal" the journal exists and runtime/cli is still in place.
    expect(seen).toEqual([
      ["after-journal", true, true],
      ["after-journal", true, true],
    ]);
  });

  it("after the first rename the journal is on disk and runtime/cli is missing until the repair", async () => {
    await crash("after-first-rename");
    expect(existsSync(join(runtime, SWAP_JOURNAL))).toBe(true);
    expect(existsSync(cur())).toBe(false);
    const w = world();
    expect(await runRuntimeCommand(w.ctx, "repair")).toBe(0);
    expect(w.out[0]).toBe(words.repaired(INSTALLED));
    expectWhole(INSTALLED);
  });

  it("a swap that reached runtime/cli but not its post-check gets the post-check at the repair, and a failure swaps back", async () => {
    await crash("after-second-rename");
    const w = world({ brokenPostCheck: true });
    expect(await runRuntimeCommand(w.ctx, "repair")).toBe(0);
    expectWhole(INSTALLED);
    expect(existsSync(prev())).toBe(false);
  });

  const rollbackPoints: SwapPoint[] = ["after-journal", "after-first-rename", "after-second-rename", "after-third-rename", "before-journal-removed"];
  for (const point of rollbackPoints) {
    it(`--rollback cut off ${point}: --repair leaves one whole version and cli.prev`, async () => {
      expect(await runUpdate(world().ctx)).toBe(0);
      const w = world();
      const service = { kind: "runtime" as const, path: entry(cur()), node };
      const { resolveContext } = await import("../src/update/run.js");
      await expect(runtimeRollback(service, resolveContext(w.ctx), db, crashAt(point))).rejects.toThrow(`crash at ${point}`);
      expect(await runRuntimeCommand(world().ctx, "repair")).toBe(0);
      const now = versionAt(cur());
      expect([INSTALLED, LATEST]).toContain(now);
      expectWhole(now);
      expect(versionAt(prev())).toBe(now === INSTALLED ? LATEST : INSTALLED);
    });
  }
});

describe("tidegap update: a rename that fails during the runtime swap", () => {
  it("the update swap is repaired in the same run: the old version whole, the run file failed", async () => {
    const hook = (p: SwapPoint) => {
      if (p === "after-first-rename") rmSync(fresh(), { recursive: true, force: true });
    };
    const w = world({ ctx: { updateRuntime: (copy, c, d) => runtimeUpdate(copy, c, d, hook) } });
    expect(await runUpdate(w.ctx)).toBe(1);
    expectWhole(INSTALLED);
    expect(w.err.at(-1)).toMatch(/^The swap stopped \(ENOENT.*\); the runtime folder holds 1\.0\.0\.$/);
    expect(runFile().state).toBe("failed");
    expect(existsSync(join(tidegapHome, "update.lock"))).toBe(false);
    expect(await prints(w)).toBe(INSTALLED);
  });

  it("the rollback swap is repaired in the same run: one whole version", async () => {
    expect(await runUpdate(world().ctx)).toBe(0);
    const w = world();
    const service = { kind: "runtime" as const, path: entry(cur()), node };
    const { resolveContext } = await import("../src/update/run.js");
    const hook = (p: SwapPoint) => {
      if (p === "after-first-rename") rmSync(prev(), { recursive: true, force: true });
    };
    expect(await runtimeRollback(service, resolveContext(w.ctx), db, hook)).toBe(1);
    expectWhole(LATEST);
    expect(w.err.at(-1)).toMatch(/^The swap stopped \(ENOENT.*\); the runtime folder holds 1\.1\.0\.$/);
  });
});

/** The earlier backup (`cli.prev`) of a runtime folder updated before: a swap that fails keeps it (it waits as `cli.older`). */
describe("tidegap update: the earlier cli.prev while a swap is not safe", () => {
  const older = () => join(runtime, "cli.older");
  beforeEach(() => writeCli(prev(), "0.9.0"));

  it("a rename that fails keeps the earlier cli.prev", async () => {
    const hook = (p: SwapPoint) => {
      if (p === "after-first-rename") rmSync(fresh(), { recursive: true, force: true });
    };
    expect(await runUpdate(world({ ctx: { updateRuntime: (copy, c, d) => runtimeUpdate(copy, c, d, hook) } }).ctx)).toBe(1);
    expectWhole(INSTALLED);
    expect(versionAt(prev())).toBe("0.9.0");
    expect(existsSync(older())).toBe(false);
  });

  it("a swapped-in version that does not start is swapped back, and the earlier cli.prev stays", async () => {
    expect(await runUpdate(world({ brokenPostCheck: true }).ctx)).toBe(1);
    expectWhole(INSTALLED);
    expect(versionAt(prev())).toBe("0.9.0");
    expect(existsSync(older())).toBe(false);
  });

  it("a crash after the first rename: --repair puts the old version and the earlier cli.prev back", async () => {
    const w = world({ ctx: { updateRuntime: (copy, c, d) => runtimeUpdate(copy, c, d, crashAt("after-first-rename")) } });
    await expect(runUpdate(w.ctx)).rejects.toThrow("crash at after-first-rename");
    expect(await runRuntimeCommand(world().ctx, "repair")).toBe(0);
    expectWhole(INSTALLED);
    expect(versionAt(prev())).toBe("0.9.0");
    expect(existsSync(older())).toBe(false);
  });

  for (const [name, cut] of [["after its swap back", () => {}], ["while it removed the failed version", () => rmSync(entry(prev()))]] as const) {
    it(`an undo cut off ${name}: --repair drops the failed version and puts the earlier cli.prev back`, async () => {
      renameSync(prev(), older());
      writeCli(prev(), LATEST);
      cut();
      writeFileSync(join(runtime, SWAP_JOURNAL), JSON.stringify({ from: LATEST, to: INSTALLED, step: "rollback", started_at: "2026-12-24T12:00:00.000Z" }));
      expect(await runRuntimeCommand(world().ctx, "repair")).toBe(0);
      expectWhole(INSTALLED);
      expect(versionAt(prev())).toBe("0.9.0");
      expect(existsSync(older())).toBe(false);
    });
  }

  it("a swap that passed its post-check replaces the earlier cli.prev", async () => {
    expect(await runUpdate(world().ctx)).toBe(0);
    expectWhole(LATEST);
    expect(versionAt(prev())).toBe(INSTALLED);
    expect(existsSync(older())).toBe(false);
  });
});

describe("tidegap update: a swap back that stopped before its first rename", () => {
  // The undo of a failed post-check wrote its journal, then its first rename failed: `cli` still holds the version that does not start.
  const undoCutOff = () => writeFileSync(join(runtime, SWAP_JOURNAL), JSON.stringify({ from: LATEST, to: INSTALLED, step: "rollback", started_at: "2026-12-24T12:00:00.000Z" }));

  it("--repair swaps the version that does not start out, and the sentence names the version on disk", async () => {
    expect(await runUpdate(world().ctx)).toBe(0);
    undoCutOff();
    const w = world({ brokenPostCheck: true });
    expect(await runRuntimeCommand(w.ctx, "repair")).toBe(0);
    expectWhole(INSTALLED);
    expect(w.out[0]).toBe(words.repaired(INSTALLED));
    expect(await prints(w)).toBe(INSTALLED);
  });

  it("when the swap back fails again, --repair says so and never says Repaired", async () => {
    expect(await runUpdate(world().ctx)).toBe(0);
    undoCutOff();
    rmSync(entry(prev()));
    const w = world({ brokenPostCheck: true });
    expect(await runRuntimeCommand(w.ctx, "repair")).toBe(1);
    expect(w.err.at(-1)).toBe(words.swapBackFailed(cur()));
    expect(w.out.join("\n")).not.toMatch(/Repaired/);
  });

  it("a cut-off --rollback whose version starts is left in place, and the sentence names it", async () => {
    expect(await runUpdate(world().ctx)).toBe(0);
    undoCutOff();
    const w = world();
    expect(await runRuntimeCommand(w.ctx, "repair")).toBe(0);
    expectWhole(LATEST);
    expect(w.out[0]).toBe(words.repaired(LATEST));
  });
});

describe("tidegap update: provider SDKs installed as plain dependencies", () => {
  it("a kept SDK with no record in the new release refuses; nothing is swapped", async () => {
    rmSync(cur(), { recursive: true, force: true });
    writeCli(cur(), INSTALLED, { [OPENAI]: "7.80.0" }, { peerDependencies: {}, dependencies: { [OPENAI]: "^7.80.0" }, tidegap: undefined });
    const w = world({ noRecord: true });
    expect(await runUpdate(w.ctx)).toBe(1);
    expect(w.err.at(-1)).toBe(words.sdkNoRecord(OPENAI, LATEST));
    expectWhole(INSTALLED);
    expect(existsSync(prev())).toBe(false);
    // Staged before the record is read, then removed: no audit, no build, no swap ran.
    expect(existsSync(join(runtime, "cli.stage"))).toBe(false);
    expect(existsSync(fresh())).toBe(false);
    expect(npmVerbs(w)).toEqual(["view @tidegap/cli@1.1.0", "install --prefix"]);
  });
});
