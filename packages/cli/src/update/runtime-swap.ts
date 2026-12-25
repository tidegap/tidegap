/**
 * `tidegap update` for the runtime folder (`<Tidegap home>/runtime/cli`,
 * KTD7): stage the new version with npm, check its signatures, lay out
 * `cli.new`, self-test it with the service's `node`, then swap it in by two
 * renames inside the runtime folder under the tick lock. A journal written
 * before the first rename makes every crash point repairable: the next
 * update, `--repair` or `--rollback` reads it first and leaves `runtime/cli`
 * as one whole version.
 *
 *   update:   cli.prev -> cli.older, cli -> cli.prev, cli.new -> cli
 *   rollback: cli -> cli.new, cli.prev -> cli, cli.new -> cli.prev
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic-file.js";
import {
  auditFailure,
  INSTALL_MS,
  npmNextTo,
  QUICK_MS,
  resolveContext,
  restartServices,
  selfTest,
  selfTestEnv,
  serviceCopies,
  targetVersion,
  toolEnv,
  versionIn,
  versionOf,
  why,
  withUpdateSession,
  type Copy,
  type Resolved,
  type UpdateContext,
  type UpdateSession,
} from "./run.js";
import { words } from "./words.js";

/** The swap journal in the runtime folder. */
export const SWAP_JOURNAL = "update-swap.json";
const CUR = "cli";
const NEW = "cli.new";
const PREV = "cli.prev";
/** The `cli.prev` of the swap before, kept while an update swap is not yet safe ({@link settleOlder}). */
const OLDER = "cli.older";
/** The npm staging prefix: inside the runtime folder, so the layout and the swap are renames on one file system. */
const STAGE = "cli.stage";
/** The entry the plist and unit name (KTD7: it never changes). */
const ENTRY = join("dist", "index.js");
const CLI = "@tidegap/cli";
const EXACT = /^\d+\.\d+\.\d+$/;
/** The optional native SQLite module of the core; without its `.node` binary the CLI uses node:sqlite. */
const SQLITE = "better-sqlite3";
/** The provider SDKs a runtime folder may hold (KTD8). */
const PROVIDER_SDKS = ["@anthropic-ai/sdk", "openai"];

/** The journal: the version in `cli` before the swap, the version that goes in, and which swap. */
export interface SwapJournal {
  from: string;
  to: string;
  step: "update" | "rollback";
  started_at: string;
}

/** Where a swap may crash; the tests throw at each one. */
export type SwapPoint = "before-journal" | "after-journal" | "after-first-rename" | "after-second-rename" | "after-third-rename" | "before-journal-removed";

type OnPoint = (point: SwapPoint) => void;
const noPoint: OnPoint = () => {};

/** A throw of the test hook: it stands for a crash, so it leaves the files as they are. */
class HookThrow {
  constructor(readonly error: unknown) {}
}

/**
 * Run one swap. A file system error (a rename that fails) is repaired in this
 * process by the journal's rule and returned; a hook's throw goes on as the crash.
 */
function guardedSwap(runtime: string, swap: (onPoint: OnPoint) => void, onPoint: OnPoint): string | undefined {
  try {
    swap((p) => {
      try {
        onPoint(p);
      } catch (e) {
        throw new HookThrow(e);
      }
    });
    return undefined;
  } catch (e) {
    if (e instanceof HookThrow) throw e.error;
    repairSwap(runtime);
    remove(runtime, NEW);
    settleOlder(runtime);
    return (e as Error)?.message ?? String(e);
  }
}

/** The runtime folder of the Tidegap home. */
const runtimeDir = (tidegapHome: string): string => join(tidegapHome, "runtime");

/** A copy that can start: its package.json and its entry. */
const whole = (dir: string): boolean => existsSync(join(dir, "package.json")) && existsSync(join(dir, ENTRY));

/** The journal, or undefined. An unreadable journal reads as an update swap: its repair only undoes. */
export function readJournal(runtime: string): SwapJournal | undefined {
  const path = join(runtime, SWAP_JOURNAL);
  if (!existsSync(path)) return undefined;
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as Partial<SwapJournal>;
    return { from: String(j.from ?? ""), to: String(j.to ?? ""), step: j.step === "rollback" ? "rollback" : "update", started_at: String(j.started_at ?? "") };
  } catch {
    return { from: "", to: "", step: "update", started_at: "" };
  }
}

const writeJournal = (runtime: string, j: SwapJournal) => writeFileAtomic(join(runtime, SWAP_JOURNAL), `${JSON.stringify(j)}\n`);
const removeJournal = (runtime: string) => rmSync(join(runtime, SWAP_JOURNAL), { force: true });
const remove = (runtime: string, name: string) => rmSync(join(runtime, name), { recursive: true, force: true });
const move = (runtime: string, from: string, to: string) => renameSync(join(runtime, from), join(runtime, to));
const postCheckLine = (wanted: string, after: string | undefined) => words.postCheckFailed(wanted, after ? `printed ${after}` : "it printed no version");

/**
 * The update swap: `cli.new` becomes `cli`, the old `cli` becomes
 * `cli.prev`. An older `cli.prev` waits as `cli.older` until the new version
 * passes its post-check, so a swap that fails keeps it.
 */
function swapIn(runtime: string, j: SwapJournal, onPoint: OnPoint = noPoint): void {
  onPoint("before-journal");
  writeJournal(runtime, j);
  onPoint("after-journal");
  remove(runtime, OLDER);
  if (existsSync(join(runtime, PREV))) move(runtime, PREV, OLDER);
  move(runtime, CUR, PREV);
  onPoint("after-first-rename");
  move(runtime, NEW, CUR);
  onPoint("after-second-rename");
}

/** The rollback swap: `cli.prev` and `cli` trade places, through `cli.new`. */
function swapBack(runtime: string, j: SwapJournal, onPoint: OnPoint = noPoint): void {
  remove(runtime, NEW);
  onPoint("before-journal");
  writeJournal(runtime, j);
  onPoint("after-journal");
  move(runtime, CUR, NEW);
  onPoint("after-first-rename");
  move(runtime, PREV, CUR);
  onPoint("after-second-rename");
  move(runtime, NEW, PREV);
  onPoint("after-third-rename");
}

/**
 * The repair rule, from the journal and what is on disk. An update swap is
 * undone when `cli` is missing (`cli.prev` goes back) and kept when `cli`
 * exists; a rollback swap is finished. Then `cli.new` and the journal go.
 * Returns the journal it handled, or undefined when there was none.
 */
function repairSwap(runtime: string): SwapJournal | undefined {
  const j = readJournal(runtime);
  if (!j) return undefined;
  const has = (name: string) => existsSync(join(runtime, name));
  if (!has(CUR) && has(PREV)) move(runtime, PREV, CUR);
  if (!has(CUR) && has(NEW)) move(runtime, NEW, CUR);
  if (j.step === "rollback" && has(NEW) && !has(PREV)) move(runtime, NEW, PREV);
  remove(runtime, NEW);
  removeJournal(runtime);
  return j;
}

/** `cli.older` goes back to `cli.prev` when the swap left none, else it goes: a swap that failed keeps the earlier backup. */
function settleOlder(runtime: string): void {
  if (!existsSync(join(runtime, PREV)) && existsSync(join(runtime, OLDER))) move(runtime, OLDER, PREV);
  remove(runtime, OLDER);
}

/** Lay out `dest` from an npm prefix: `node_modules/@tidegap/cli` becomes `dest`, the other packages its `node_modules`. */
function layOut(stage: string, dest: string): void {
  const modules = join(stage, "node_modules");
  renameSync(join(modules, "@tidegap", "cli"), dest);
  const into = join(dest, "node_modules");
  mkdirSync(into, { recursive: true });
  for (const name of readdirSync(modules)) {
    if (name === ".package-lock.json") continue;
    // A package npm nested under the CLI already wins over the hoisted one of the same name.
    const children = name.startsWith("@") ? readdirSync(join(modules, name)).map((child) => join(name, child)) : [name];
    for (const rel of children) {
      if (existsSync(join(into, rel))) continue;
      mkdirSync(join(into, rel, ".."), { recursive: true });
      renameSync(join(modules, rel), join(into, rel));
    }
  }
}

/**
 * The provider SDKs the old runtime has, each at the version the new CLI
 * records (`tidegap.testedSdks`, KTD8). An SDK the old runtime lacks is not
 * installed. Returns the name of a kept SDK with no record instead.
 */
function keptSdks(c: Resolved, oldCli: string, newCli: string): [string, string][] | string {
  const read = (dir: string): Record<string, unknown> => {
    try {
      return JSON.parse(c.readFile(join(dir, "package.json"))) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const record = ((read(newCli).tidegap as { testedSdks?: Record<string, unknown> } | undefined)?.testedSdks ?? {}) as Record<string, unknown>;
  const oldPeers = Object.keys((read(oldCli).peerDependencies as Record<string, unknown> | undefined) ?? {});
  // The provider SDKs are always looked for: a runtime that installed them as plain dependencies has no peer entry.
  const names = [...new Set([...PROVIDER_SDKS, ...Object.keys(record), ...oldPeers])].sort();
  const kept: [string, string][] = [];
  for (const name of names) {
    if (!c.exists(join(oldCli, "node_modules", name, "package.json"))) continue;
    const version = record[name];
    if (typeof version !== "string" || !EXACT.test(version)) return name;
    kept.push([name, version]);
  }
  return kept;
}

/** R11: each kept SDK imports from the new folder with the service's `node`. Returns the failure, or undefined. */
async function sdkImports(c: Resolved, node: string, dir: string, sdks: string[]): Promise<string | undefined> {
  for (const sdk of sdks) {
    const r = await c.exec(node, ["--input-type=module", "-e", "await import(process.argv[1])", sdk], { env: selfTestEnv(c, node, c.tmpDir), cwd: dir, timeoutMs: QUICK_MS });
    if (r.status !== 0) return words.sdkFailed(sdk, why(r));
  }
  return undefined;
}

/** The sentence of a failed `npm rebuild`: the package npm names, else npm's line (the staging path is never printed). */
function rebuildCause(line: string, stage: string): string {
  const pkg = /node_modules[\\/]((?:@[^\\/\s]+[\\/])?[^\\/\s]+)[\\/]?\s*$/.exec(line)?.[1];
  return pkg ? words.rebuildPackage(pkg) : words.rebuildFailed(line.replaceAll(stage, "the staging folder"));
}

/**
 * After a failed rebuild: true when the staged SQLite module has no `.node`
 * binary, and then its `build` folder (the failed compile, about 15 MB) goes.
 * A module with a binary keeps every file. A remove that fails is ignored.
 */
function dropUnbuiltSqlite(stage: string): boolean {
  const dir = join(stage, "node_modules", SQLITE);
  let names: string[];
  try {
    // Only a real folder of the staging folder: a link on the path is never followed out of it.
    if (realpathSync(dir) !== join(realpathSync(stage), "node_modules", SQLITE)) return false;
    // A recursive read does not follow a link to a folder, so it ends.
    names = readdirSync(dir, { recursive: true, encoding: "utf8" });
  } catch {
    return false;
  }
  if (names.some((name) => name.endsWith(".node"))) return false;
  try {
    // A `build` that is a link loses the link only, never its target.
    rmSync(join(dir, "build"), { recursive: true, force: true });
  } catch {
    // The swap goes on with the leftover.
  }
  return true;
}

/** Swap the failed new version out again and drop it. True when `cli` prints `version` afterwards. */
async function undoSwap(c: Resolved, node: string, runtime: string, failed: string, version: string): Promise<boolean> {
  if (!whole(join(runtime, PREV))) return false;
  try {
    swapBack(runtime, { from: failed, to: version, step: "rollback", started_at: c.now().toISOString() });
    // The failed version goes while the journal is still on disk, so a crash here repairs to the earlier backup.
    remove(runtime, PREV);
    removeJournal(runtime);
    settleOlder(runtime);
  } catch {
    return false;
  }
  return (await versionOf(c, node, join(runtime, CUR, ENTRY))) === version;
}

/**
 * KTD7's first step: finish or undo a recorded swap (under the tick lock,
 * then the services step), and remove a leftover `cli.new` or staging folder.
 * Returns the exit code of a refusal or a failure, else whether it repaired.
 */
async function recover(c: Resolved, s: UpdateSession, runtime: string, node: string, db: string): Promise<number | boolean> {
  let repaired = false;
  if (readJournal(runtime)) {
    if (!s.takeTickLock()) return c.err(s.busyLine()), 1;
    const j = repairSwap(runtime);
    // A swap that reached `cli` but not its post-check gets the post-check now.
    const cur = join(runtime, CUR);
    if (j && j.step === "update" && j.from && versionIn(c, cur) === j.to && (await versionOf(c, node, join(cur, ENTRY))) !== j.to) {
      if (!(await undoSwap(c, node, runtime, j.to, j.from))) return c.err(words.swapBackFailed(cur)), 1;
    }
    // A swap back that stopped before its first rename (an undo that failed, a cut-off --rollback): `cli` still holds the
    // version it was to replace. When that version does not start, the swap back runs now.
    const from = versionIn(c, cur);
    if (j?.step === "rollback" && from && from !== j.to && versionIn(c, join(runtime, PREV)) === j.to && (await versionOf(c, node, join(cur, ENTRY))) !== from) {
      if (!(await undoSwap(c, node, runtime, from, j.to))) return c.err(words.swapBackFailed(cur)), 1;
    }
    // An undo cut off after its swap back: `cli` holds the old version again and `cli.prev` the failed one (whole or
    // partly removed). The earlier backup still waits as `cli.older`, so the failed version goes and the backup comes back.
    if (j?.step === "rollback" && versionIn(c, cur) === j.to && existsSync(join(runtime, OLDER))) remove(runtime, PREV);
    settleOlder(runtime);
    repaired = true;
    const version = versionIn(c, cur);
    if (version) c.out(words.repaired(version));
    for (const line of await restartServices(c, s, db, false)) c.out(line);
  }
  remove(runtime, NEW);
  remove(runtime, STAGE);
  settleOlder(runtime);
  return repaired;
}

/** After a repaired swap error: the version `runtime/cli` prints decides the end state. */
async function endAfterSwapError(c: Resolved, s: UpdateSession, node: string, runtime: string, error: string): Promise<number> {
  const cur = join(runtime, CUR);
  const version = whole(cur) ? await versionOf(c, node, join(cur, ENTRY)) : undefined;
  return version ? s.end("failed", words.swapFailed(error, version), 1) : s.end("failed", words.swapBackFailed(cur), 1);
}

/** `tidegap update` when the services run the runtime folder (the `updateRuntime` seam of `run.ts`). */
export async function runtimeUpdate(copy: Copy, c: Resolved, db: string, onPoint: OnPoint = noPoint): Promise<number> {
  const runtime = runtimeDir(c.tidegapHome);
  const cur = join(runtime, CUR);
  const fresh = join(runtime, NEW);
  const stage = join(runtime, STAGE);
  const npmCmd = npmNextTo(c, copy.node);
  if (!npmCmd) return c.err(words.noNpm(copy.node)), 1;
  const env = toolEnv(c, copy.node);
  const npm = (args: string[], timeoutMs = QUICK_MS) => c.exec(npmCmd[0]!, [...npmCmd.slice(1), ...args], { env, timeoutMs });
  const install = (specs: string[]) => npm(["install", "--prefix", stage, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", ...specs], INSTALL_MS);

  try {
    return await withUpdateSession(c, db, async (s) => {
      // A running task refuses before anything is asked or written (AE4).
      if (s.busy()) return c.err(s.busyLine()), 1;
      const recovered = await recover(c, s, runtime, copy.node, db);
      if (typeof recovered === "number") return recovered;
      if (!whole(cur)) return c.err(words.runtimeBroken(cur)), 1;
      const installed = versionIn(c, cur) ?? c.running;
      const latest = await targetVersion(c, installed, npm);
      if (typeof latest === "number") return latest;
      if (s.busy()) return c.err(s.busyLine()), 1;

      // KTD7 steps 1-3, outside the tick lock: stage, audit, lay out, self-test.
      s.begin(latest, "staging");
      mkdirSync(stage, { recursive: true, mode: 0o700 });
      const staged = await install([`${CLI}@${latest}`]);
      if (staged.status !== 0) return s.end("failed", words.stageFailed(why(staged)), 1);
      const sdks = keptSdks(c, cur, join(stage, "node_modules", "@tidegap", "cli"));
      if (typeof sdks === "string") return s.end("failed", words.sdkNoRecord(sdks, latest), 1);
      if (sdks.length > 0) {
        const withSdks = await install(sdks.map(([name, version]) => `${name}@${version}`));
        if (withSdks.status !== 0) return s.end("failed", words.stageFailed(why(withSdks)), 1);
      }
      s.step("audit");
      const audit = auditFailure(await npm(["audit", "signatures", "--prefix", stage]));
      if (audit) return s.end("failed", words.auditFailed(audit), 1);
      // Install scripts (a native SQLite module for the service's node) run only after the audit.
      s.step("build");
      // A failed rebuild is said only when the self-test fails: on a Node with no prebuilt SQLite module the CLI uses node:sqlite.
      const rebuilt = await npm(["rebuild", "--prefix", stage], INSTALL_MS);
      const rebuildLine = rebuilt.status !== 0 ? rebuildCause(why(rebuilt), stage) : undefined;
      const sqliteUnbuilt = rebuildLine !== undefined && dropUnbuiltSqlite(stage);
      s.step("layout");
      try {
        layOut(stage, fresh);
      } catch (e) {
        remove(runtime, NEW);
        return s.end("failed", words.layoutFailed((e as Error).message), 1);
      }
      s.step("self-test");
      const failure =
        (await selfTest(c, copy.node, join(fresh, ENTRY), latest)) ?? (await sdkImports(c, copy.node, fresh, sdks.map(([name]) => name)));
      if (failure) {
        remove(runtime, NEW);
        s.step("rollback", failure);
        c.err(failure);
        if (rebuildLine) c.err(rebuildLine);
        const version = await versionOf(c, copy.node, join(cur, ENTRY));
        return version === installed ? s.end("rolled_back", words.runtimeKept(installed), 1) : s.end("failed", words.runtimeBroken(cur), 1);
      }

      // KTD7 steps 4-6, under the tick lock: busy test, journal, two renames, post-check.
      if (!s.takeTickLock()) {
        remove(runtime, NEW);
        return s.end("failed", s.busyLine(), 1);
      }
      s.step("swap");
      const journal: SwapJournal = { from: installed, to: latest, step: "update", started_at: c.now().toISOString() };
      const swapError = guardedSwap(runtime, (hook) => swapIn(runtime, journal, hook), onPoint);
      if (swapError !== undefined) return endAfterSwapError(c, s, copy.node, runtime, swapError);
      const after = await versionOf(c, copy.node, join(cur, ENTRY));
      if (after !== latest) {
        const line = postCheckLine(latest, after);
        s.step("rollback", line);
        c.err(line);
        return (await undoSwap(c, copy.node, runtime, latest, installed))
          ? s.end("rolled_back", words.swappedBack(installed), 1)
          : s.end("failed", words.swapBackFailed(cur), 1);
      }
      settleOlder(runtime);
      onPoint("before-journal-removed");
      removeJournal(runtime);

      s.step("services");
      const [headline, ...rest] = [
        words.runtimeUpdated(latest, installed),
        ...(sqliteUnbuilt ? [words.sqliteBuiltIn] : []),
        ...(await restartServices(c, s, db, false)),
      ];
      // end() prints the headline once.
      const done = s.end("done", headline!, 0);
      for (const line of rest) c.out(line);
      for (const hint of words.hints) c.out(hint);
      return done;
    });
  } finally {
    remove(runtime, STAGE);
  }
}

/** `tidegap update --rollback`: swap `cli.prev` back under the same locks and journal. */
export async function runtimeRollback(copy: Copy, c: Resolved, db: string, onPoint: OnPoint = noPoint): Promise<number> {
  const runtime = runtimeDir(c.tidegapHome);
  const cur = join(runtime, CUR);
  return withUpdateSession(c, db, async (s) => {
    if (s.busy()) return c.err(s.busyLine()), 1;
    const recovered = await recover(c, s, runtime, copy.node, db);
    if (typeof recovered === "number") return recovered;
    if (!whole(join(runtime, PREV))) return c.err(words.noPrevious), 1;
    if (!whole(cur)) return c.err(words.runtimeBroken(cur)), 1;
    const current = versionIn(c, cur) ?? "";
    const previous = versionIn(c, join(runtime, PREV)) ?? "";
    if (!s.takeTickLock()) return c.err(s.busyLine()), 1;
    s.begin(previous, "swap");
    const journal: SwapJournal = { from: current, to: previous, step: "rollback", started_at: c.now().toISOString() };
    const swapError = guardedSwap(runtime, (hook) => swapBack(runtime, journal, hook), onPoint);
    if (swapError !== undefined) return endAfterSwapError(c, s, copy.node, runtime, swapError);
    const after = await versionOf(c, copy.node, join(cur, ENTRY));
    if (after !== previous) {
      // Trade the two back: `cli` holds the version that ran before the command.
      c.err(postCheckLine(previous, after));
      const back: SwapJournal = { from: previous, to: current, step: "rollback", started_at: c.now().toISOString() };
      const backError = guardedSwap(runtime, (hook) => swapBack(runtime, back, hook), noPoint);
      if (backError !== undefined) return endAfterSwapError(c, s, copy.node, runtime, backError);
      removeJournal(runtime);
      return s.end("failed", words.runtimeKept(current), 1);
    }
    onPoint("before-journal-removed");
    removeJournal(runtime);
    s.step("services");
    const [headline, ...rest] = [words.rolledBackRuntime(previous, current), ...(await restartServices(c, s, db, false))];
    const done = s.end("done", headline!, 0);
    for (const line of rest) c.out(line);
    return done;
  });
}

/** `tidegap update --repair`: finish or undo a recorded swap and remove the leftovers, nothing else. */
export async function runtimeRepair(copy: Copy, c: Resolved, db: string): Promise<number> {
  const runtime = runtimeDir(c.tidegapHome);
  const cur = join(runtime, CUR);
  if (!existsSync(runtime)) return c.out(words.noRuntime(runtime)), 0;
  return withUpdateSession(c, db, async (s) => {
    if (s.busy()) return c.err(s.busyLine()), 1;
    const recovered = await recover(c, s, runtime, copy.node, db);
    if (typeof recovered === "number") return recovered;
    if (!whole(cur)) return c.err(words.runtimeBroken(cur)), 1;
    if (!recovered) c.out(words.nothingToRepair(versionIn(c, cur) ?? "an unknown version"));
    return 0;
  });
}

/**
 * `tidegap update --rollback` and `--repair`. Both act on the runtime folder
 * with the service's `node`; `--rollback` needs the services to run it,
 * `--repair` also serves a copy started from elsewhere (`npx`) after a crash.
 */
export async function runRuntimeCommand(ctx: UpdateContext, action: "rollback" | "repair"): Promise<number> {
  const c = resolveContext(ctx);
  const { running, service, db } = await serviceCopies(c);
  const target = service ?? running;
  if (action === "repair") return runtimeRepair(target, c, db);
  if (target.kind !== "runtime") return c.err(words.notRuntime(words.copyLine(target.kind, target.path))), 1;
  return runtimeRollback(target, c, db);
}
