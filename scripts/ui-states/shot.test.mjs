// Tests for the mockup shot harness: the registry, the scenarios it names,
// the isolated home and the refusals. No browser runs here.
// Run: node --test scripts/ui-states/shot.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { REAL_HOME, ROOT } from "../qa/env.mjs";
import { SHOT_NOW, withClock } from "./clock.mjs";
import { assertIdsExist, SCENARIOS, sql, USAGE_ENV } from "./scenarios.mjs";
import { BLOCK, DESIGN, DESIGN_WIDTH, designIds, designWindows, GROUPS, loadRegistry, parseArgs, plan, resolveOut, shotEnv, shotHome, STUB_KINDS, SURFACES, TIME_ZONE, VIEWPORTS, WINDOW } from "./shot.mjs";

const SHOT = join(dirname(fileURLToPath(import.meta.url)), "shot.mjs");
const shot = (...args) => spawnSync(process.execPath, [SHOT, ...args], { encoding: "utf8", timeout: 30_000 });
const inside = (path, dir) => {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

test("the registry holds the 52 mockup ids plus design-system, each once, in design.html order", async () => {
  const ids = (await loadRegistry()).map((e) => e.id);
  const design = designIds();
  assert.equal(design.length, 53);
  assert.ok(design.includes("design-system"));
  assert.deepEqual(ids, design);
  assert.equal(new Set(ids).size, ids.length);
});

test("every entry names an existing scenario, surface, group, window size and stub kind, and is not ready yet", async () => {
  for (const e of await loadRegistry()) {
    assert.ok(Object.hasOwn(SCENARIOS, e.scenario), `${e.id}: scenario ${e.scenario}`);
    assert.ok(SURFACES.includes(e.surface), `${e.id}: surface ${e.surface}`);
    assert.ok(GROUPS.includes(e.group), `${e.id}: group ${e.group}`);
    for (const v of [e.viewport].flat()) assert.ok(Object.hasOwn(VIEWPORTS, v) || v === WINDOW || v === BLOCK, `${e.id}: viewport ${v}`);
    for (const s of [...(e.stubs ?? []), ...(e.variants ?? []).flatMap((v) => v.stubs ?? [])]) assert.ok(STUB_KINDS.includes(s.kind), `${e.id}: stub ${s.kind}`);
    if (e.surface === "page") assert.match(e.route ?? "", /^#\//, `${e.id}: a page entry has a route`);
    assert.equal(typeof e.ready, "boolean", `${e.id}: ready is true or false`);
  }
});

test("the scenario home is outside the real home and its Tidegap folders", () => {
  const qa = shotHome(47_601);
  try {
    assert.ok(!inside(qa.home, REAL_HOME), qa.home);
    for (const real of [".tidegap", ".claude", join(".config", "tidegap")]) assert.ok(!inside(qa.home, join(REAL_HOME, real)));
    assert.equal(qa.env.HOME, qa.home);
    assert.ok(!inside(qa.db, join(REAL_HOME, ".tidegap")));
  } finally {
    qa.dispose();
  }
});

test("pictures never land in the repo: --out inside it is refused, the default is under the temp dir", () => {
  assert.throws(() => resolveOut(join(ROOT, "shots")), /inside the repo/);
  assert.throws(() => resolveOut(ROOT), /inside the repo/);
  assert.ok(inside(resolveOut(undefined, "run-1"), tmpdir()));
  const r = shot("agenda", "--out", join(ROOT, "docs", "shots"));
  assert.equal(r.status, 2);
  assert.match(r.stdout, /inside the repo/);
});

test("an unknown id exits with the list of ids", async () => {
  const r = shot("agenda,no-such-id");
  assert.equal(r.status, 2);
  assert.match(r.stdout, /unknown id no-such-id/);
  for (const id of designIds()) assert.ok(r.stdout.includes(`\n${id}`), id);
});

test("--list lists the 53 ids; port 47821 and bad flags are refused", () => {
  const r = shot("--list");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^53 ids$/m);
  assert.throws(() => parseArgs(["agenda", "--port", "47821"]), /real page server/);
  assert.throws(() => parseArgs(["agenda", "--theme", "sepia"]), /--theme/);
  assert.throws(() => parseArgs(["agenda", "--nope"]), /unknown flag/);
  assert.deepEqual(parseArgs(["agenda,jobs", "timeline", "--theme", "dark"]).ids, ["agenda", "jobs", "timeline"]);
});

test("each entry names the chrome its mockup window draws around the page, and every window it names exists", async () => {
  for (const e of await loadRegistry()) {
    const windows = designWindows(e.id);
    assert.equal(e.chrome, windows[e.window ?? 0]?.chrome, `${e.id}: chrome`);
    // A variant of a windowless section pairs by the block, as its entry does.
    const byBlock = windows.length === 0 && [e.viewport].flat().includes(BLOCK);
    for (const v of e.variants ?? []) assert.ok(byBlock || windows[v.window ?? e.window ?? 0], `${e.id} ${v.name}: window ${v.window}`);
    if ([e.viewport].flat().includes(WINDOW)) assert.ok(windows.length > 0, `${e.id}: viewport window without a window`);
    // A section without a window pairs by its content block: the entry names the render's block.
    if ([e.viewport].flat().includes(BLOCK)) {
      assert.equal(windows.length, 0, `${e.id}: viewport block, but the mockup draws a window`);
      assert.equal(typeof e.block, "string", `${e.id}: viewport block names no block`);
    }
  }
});

test("a render pairs with the mockup window of its size, at the window's content size; other sizes get no pair", () => {
  const win = { width: 1100, height: 708, outer: { width: 1100, height: 760 } };
  assert.deepEqual(plan("mac", win), { size: { width: 1100, height: 708 }, win });
  assert.deepEqual(plan(WINDOW, win), { size: { width: 1100, height: 708 }, win });
  assert.deepEqual(plan("wide", win), { size: VIEWPORTS.wide, win: undefined });
  assert.deepEqual(plan("wide", undefined), { size: VIEWPORTS.wide, win: undefined });
  assert.throws(() => plan(WINDOW, undefined), /draws no window/);
});

test("a section without a window pairs by its content block, rendered at the design page's width", async () => {
  const block = { width: 1376, height: 1106, block: true };
  assert.deepEqual(plan(BLOCK, block), { size: { width: DESIGN_WIDTH, height: 1106 }, win: block });
  assert.deepEqual(plan(BLOCK, { ...block, height: 400 }).size, { width: DESIGN_WIDTH, height: VIEWPORTS.wide.height });
  assert.throws(() => plan(BLOCK, { width: 1280, height: 848, outer: { width: 1280, height: 900 } }), /draws a window/);
  // A block is never taken for a window of another viewport's size.
  assert.deepEqual(plan("wide", block), { size: VIEWPORTS.wide, win: undefined });
  assert.equal(DESIGN_WIDTH, Number(/<meta name="viewport" content="width=(\d+)">/.exec(readFileSync(DESIGN, "utf8"))[1]));
  const registry = await loadRegistry();
  for (const id of ["design-system", "confirmations"]) {
    assert.deepEqual(designWindows(id), [], id);
    assert.equal(registry.find((e) => e.id === id).viewport, BLOCK, id);
  }
});

test("every process of a scenario runs on the fixed clock and zone; the usage scenario never turns on the Keychain read", () => {
  const qa = shotHome(47_602);
  try {
    const env = shotEnv(qa, { tg: 1, sink: 2 });
    assert.equal(env.TZ, TIME_ZONE);
    assert.ok(inside(env.CODEX_HOME, qa.home));
    const r = spawnSync(process.execPath, ["-e", "console.log(Date.now(), new Date().toISOString(), new Date(0).getTime(), typeof Date())"], { env, encoding: "utf8" });
    const [now, iso, zero, str] = r.stdout.trim().split(" ");
    assert.ok(Number(now) - SHOT_NOW >= 0 && Number(now) - SHOT_NOW < 5_000, now);
    assert.match(iso, /^2026-12-05T10:40:0/);
    assert.equal([zero, str].join(" "), "0 string");
    assert.equal(USAGE_ENV.TIDEGAP_USAGE_OAUTH, "0");
  } finally {
    qa.dispose();
  }
});

test("the harness seeds on a frozen clock and gets the real one back", async () => {
  const seen = await withClock(SHOT_NOW, async () => [Date.now(), new Date().getTime()]);
  assert.deepEqual(seen, [SHOT_NOW, SHOT_NOW]);
  assert.ok(Date.now() > SHOT_NOW + 1 || Date.now() < SHOT_NOW);
});

test("a route id the scenario's ledger does not hold fails the id", () => {
  const qa = shotHome(47_603);
  try {
    mkdirSync(dirname(qa.db), { recursive: true });
    sql(qa.db, (d) => d.exec("CREATE TABLE tasks (task_id TEXT); CREATE TABLE jobs (job_id TEXT); INSERT INTO tasks VALUES ('t1'); INSERT INTO jobs VALUES ('j1');"));
    assert.doesNotThrow(() => assertIdsExist(qa.db, { a: "t1", b: "j1" }));
    assert.throws(() => assertIdsExist(qa.db, { a: "t1", gone: "t2" }), /gone=t2/);
  } finally {
    qa.dispose();
  }
});
