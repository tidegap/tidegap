#!/usr/bin/env node
// Render mockup ids of the redesign beside their mockups.
//
//   pnpm ui:shot <id>[,<id>…]|all [--theme light|dark|both] [--out <dir>] [--port <n>] [--force] [--keep]
//   pnpm ui:shot --list
//
// For each id: the `#<id>` section of docs/design/2026-12-05-redesign/design.html
// as `<id>-<theme>-mockup.png` and each window drawn in it as
// `<id>-<theme>-window-<n>.png`; and, once the id's screen is built (`ready`
// in scripts/ui-states/states/<group>.mjs, or with --force), the page itself
// as `<id>-<theme>.png` and the render beside its mockup window as
// `<id>-<theme>-side.png`. A variant adds its name
// (`loading-error-failed-dark.png`), a second window size its name
// (`agenda-wide-light.png`).
//
// The page: the id's scenario (scenarios.mjs, then the entry's `prepare`) is
// seeded into an isolated home (scripts/qa/env.mjs: temp HOME, launchctl and
// friends shimmed, no provider secrets), on a fixed clock (clock.mjs: Sat 5
// Dec 2026 11:40 in Europe/Paris, in this process while it seeds and in every
// child), so a picture taken today equals one taken next month. For each
// picture the home is put back as the scenario left it and the built CLI's
// page server starts on it with TIDEGAP_UI_NEXT=1 on its own port (--port,
// else 47690; never 47821); the id's route opens at its window size with
// the page's clock fixed too, and the theme as the system's. Stubs answer API
// calls the id names with a hold or a 500. A state the run cannot build fails
// the id (a stub no request reached, a route id the scenario does not hold, a
// page error, a ready id with nothing to open); it never yields a picture of
// another state. The real ~/.tidegap, ~/.config/tidegap, ~/.claude and launchd
// labels are fingerprinted before and after the run (scripts/qa/env.mjs); a
// change fails the run.
//
// The mockup: `<id>-<theme>-mockup.png` is the whole `#<id>` section. The
// side-by-side picture pairs the render with the content area of the
// mockup's window (`window`: its index in the section, default 0), without
// the title bar or browser bar the mockup draws around it (`chrome` names
// it), at the same pixel size: a window-sized render is taken at that content
// size. A section that draws no window (design-system, confirmations, a
// popover or dialog drawn alone) pairs by its content block instead: the
// section less its heading and caption, as `<id>-<theme>-block.png`, beside
// the render's block (the entry's `block` selector) taken at the design
// page's width (1440, viewport `block`), so both lay out at the same width.
// Any other render whose window size has no window in the mockup gets no
// side picture; the line says so.
//
// Pictures go to $TMPDIR/tidegap-ui-shots/<run>/, or --out, never into the
// repo. One run at a time; never beside `pnpm qa ui`. Needs `pnpm build`.
// Renderer: playwright-core with the installed Google Chrome, or the browser
// at TIDEGAP_CHROME_PATH.
//
// Entry fields: id, surface (page, gallery, extension, mac-native), scenario,
// route (`{completed}` and the like name a scenario's task or job), viewport
// (wide, desk = 1440 wide, mac, narrow, tall, window = the mockup window's size, block = the
// section's content block at the design page's width; or a list), window,
// chrome, block (selector of the render's block, with viewport block), token
// (false: open without one), stubs ([{ path, kind: hold
// | 500 | 500-after-load }]), region (the page server's --region: FR when
// absent, null for none), variants ([{ name, stubs, window, region }]), note,
// ready; hooks for a screen that needs them: prepare(ctx) after the scenario
// and before the server starts (extra rows, files; see scenarios.mjs),
// open(ctx) instead of the route, steps(ctx) after it, snapshot(ctx) for a
// Mac-native id (returns text).

import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CLI, compareProof, createQaEnv, FAKE_TG_TOKEN, REAL_HOME, ROOT, snapshotRealState } from "../qa/env.mjs";
import { clockEnv, SHOT_NOW, withClock } from "./clock.mjs";
import { assertIdsExist, SCENARIOS } from "./scenarios.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DESIGN = join(ROOT, "docs/design/2026-12-05-redesign/design.html");
export const GROUPS = ["shell", "system", "agenda", "rows", "task", "jobs", "job-form", "journal", "timeline", "settings", "notifications", "extension", "mac"];
export const VIEWPORTS = { wide: { width: 1280, height: 900 }, desk: { width: 1440, height: 900 }, mac: { width: 1100, height: 760 }, narrow: { width: 420, height: 860 }, tall: { width: 1280, height: 1700 } };
/** A viewport name beyond VIEWPORTS: the size of the entry's mockup window. */
export const WINDOW = "window";
/** A viewport name beyond VIEWPORTS: the design page's width, for a section that draws no window. */
export const BLOCK = "block";
/** The width design.html is drawn at (its viewport meta). */
export const DESIGN_WIDTH = 1440;
export const SURFACES = ["page", "gallery", "extension", "mac-native"];
export const STUB_KINDS = ["hold", "500", "500-after-load"];
export const THEMES = ["light", "dark"];
/** Every page opens in this zone, so its times read the same on every machine. */
export const TIME_ZONE = "Europe/Paris";
/** The owner's page server. */
const REAL_PORT = 47821;
/** The page server's port unless --port: fixed, since a page may show its own address. */
export const DEFAULT_PORT = 47690;
/** The scenario home's folder name under the temp dir. */
const SHOT_HOME = "ui-shot-home";
/** A page server older than this may have passed a minute of its clock: its picture could differ from the next run's. */
const SERVER_MINUTE_MS = 50_000;

/** The mockup ids of design.html, in its order. */
export function designIds(html = readFileSync(DESIGN, "utf8")) {
  return [...html.matchAll(/<section class="mk" id="([^"]+)"/g)].map((m) => m[1]);
}

/** The windows drawn in the `#id` section, in order: size and the chrome around the page (title bar or browser bar). */
export function designWindows(id, html = readFileSync(DESIGN, "utf8")) {
  const start = html.indexOf(`<section class="mk" id="${id}"`);
  if (start < 0) return [];
  const end = html.indexOf('<section class="mk"', start + 1);
  const section = html.slice(start, end < 0 ? undefined : end);
  return [...section.matchAll(/<div class="win( brw)?" style="width:(\d+)px;height:(\d+)px">/g)].map((m) => ({
    chrome: m[1] ? "browser bar" : "title bar",
    width: Number(m[2]),
    height: Number(m[3]),
  }));
}

/** Every entry of states/<group>.mjs with its group, in design.html order. */
export async function loadRegistry(dir = join(HERE, "states")) {
  const entries = [];
  for (const group of GROUPS) {
    const mod = await import(pathToFileURL(join(dir, `${group}.mjs`)).href);
    for (const e of mod.default) entries.push({ ...e, group });
  }
  const order = designIds();
  const rank = (id) => (order.includes(id) ? order.indexOf(id) : Number.MAX_SAFE_INTEGER);
  return entries.sort((a, b) => rank(a.id) - rank(b.id));
}

const viewportsOf = (entry) => (Array.isArray(entry.viewport) ? entry.viewport : [entry.viewport]);
/** Width and height of a PNG, from its header. */
const pngSize = (bytes) => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) });

/** Throws when `path` is inside `dir` (or is it), comparing real paths where they exist. */
function assertOutside(path, dir, message) {
  const real = (p) => {
    let base = resolve(p);
    const rest = [];
    while (!existsSync(base) && dirname(base) !== base) {
      rest.unshift(base.slice(dirname(base).length + 1));
      base = dirname(base);
    }
    return join(realpathSync(base), ...rest);
  };
  const rel = relative(real(dir), real(path));
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error(message);
}

/** The output folder: `--out`, refused inside the repo, else a new run folder under the temp dir. */
export function resolveOut(out, run = new Date().toISOString().replace(/[:.]/g, "-")) {
  const dir = out ? resolve(out) : join(tmpdir(), "tidegap-ui-shots", run);
  assertOutside(dir, ROOT, `ui:shot: --out ${dir} is inside the repo; pictures never land there`);
  return dir;
}

/** The scenario's home: a QA home under the temp dir, outside the real home's Tidegap and Claude folders. */
export function shotHome(port) {
  // A fixed path: seeded rows name folders inside the home, and a picture may show them.
  const baseDir = join(tmpdir(), "tidegap-ui-shots-home");
  for (const stale of [SHOT_HOME, `${SHOT_HOME}-seeded`]) rmSync(join(baseDir, stale), { recursive: true, force: true });
  const qa = createQaEnv({ stream: "ui-shot", portBase: port, baseDir, name: SHOT_HOME });
  for (const real of [".tidegap", ".claude", join(".config", "tidegap")]) assertOutside(qa.home, join(REAL_HOME, real), `ui:shot: refusing ${qa.home}: inside the real ~/${real}`);
  return qa;
}

/** The env every process of a scenario runs with: the QA home's, the fixed zone and clock, Codex logs inside the home. */
export function shotEnv(qa, ports, now = SHOT_NOW) {
  return {
    ...qa.env,
    TIDEGAP_TELEGRAM_API_BASE: `http://127.0.0.1:${ports.tg}`,
    TIDEGAP_PUSHOVER_API_BASE: `http://127.0.0.1:${ports.sink}`,
    TZ: TIME_ZONE,
    CODEX_HOME: join(qa.home, ".codex"),
    ...clockEnv(now, qa.env),
  };
}

export function parseArgs(argv) {
  const args = { ids: [], theme: "both", out: undefined, port: undefined, force: false, keep: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--theme") args.theme = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--port") args.port = Number(argv[++i]);
    else if (a === "--force") args.force = true;
    else if (a === "--keep") args.keep = true;
    else if (a === "--list") args.list = true;
    else if (a === "--") continue;
    else if (a.startsWith("--")) throw new Error(`ui:shot: unknown flag ${a}`);
    else args.ids.push(...a.split(",").filter(Boolean));
  }
  if (!["light", "dark", "both"].includes(args.theme)) throw new Error(`ui:shot: --theme is light, dark or both, not ${args.theme}`);
  if (args.port !== undefined && (!Number.isInteger(args.port) || args.port < 1024 || args.port > 65535)) throw new Error("ui:shot: --port is a number from 1024 to 65535");
  if (args.port === REAL_PORT) throw new Error(`ui:shot: port ${REAL_PORT} is the real page server's; pick another`);
  return args;
}

function freePort() {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => ok(port));
    });
  });
}

/** `#/journal/task/{completed}` with the scenario's ids filled in. */
function fillRoute(route, ids = {}) {
  return route.replace(/\{([\w-]+)\}/g, (_, key) => {
    if (!ids[key]) throw new Error(`ui:shot: the scenario names no "${key}" for ${route}`);
    return ids[key];
  });
}

function stop(child, ms = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((ok) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      ok();
    });
    child.kill("SIGINT");
  });
}

/** Starts the page server on the home; resolves with its link once it prints one. */
function startServer(ctx, port, env, region = "FR") {
  const server = spawn(process.execPath, [CLI, "ui", "--no-open", "--db", ctx.db, "--port", String(port), ...(region ? ["--region", region] : [])], {
    env: { ...env, TIDEGAP_UI_NEXT: "1" },
    cwd: ctx.home,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const started = performance.now();
  const link = new Promise((ok, fail) => {
    let out = "";
    const timer = setTimeout(() => fail(new Error(`ui:shot: the page server did not start in 20 s: ${out.trim().split("\n")[0] ?? ""}`)), 20_000);
    const onData = (d) => {
      out += d;
      const m = /(http:\/\/127\.0\.0\.1:\d+\/\S*#token=\S+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        ok(m[1]);
      }
    };
    server.stdout.on("data", onData);
    server.stderr.on("data", onData);
    server.once("exit", (code) => fail(new Error(`ui:shot: the page server exited (${code}): ${out.trim().split("\n")[0] ?? ""}`)));
  });
  return { server, started, link };
}

/**
 * Seeds the entry's scenario (and its `prepare`) into a fresh home, keeps a
 * copy of it, and returns `serve()`: each call puts the home back as seeded
 * and starts a new page server on it, so steps that change the ledger in one
 * picture never show in the next, and each server's clock starts at `now`.
 */
async function startScenario(entry, { port, now, cache, cacheDir }) {
  const qa = shotHome(port);
  const ports = { ui: port, tg: await freePort(), sink: await freePort() };
  const env = shotEnv(qa, ports, now);
  const ctx = { home: qa.home, env, db: qa.db, now, tz: TIME_ZONE, ports, children: [], cache, cacheDir, fakeTelegramToken: FAKE_TG_TOKEN };
  const seeded = `${qa.home}-seeded`;
  let server;
  mkdirSync(dirname(ctx.db), { recursive: true });
  /** Stops the server and the fakes; removes the home unless `keep`. */
  const close = async (keep = false) => {
    if (server) await stop(server);
    for (const c of ctx.children) await stop(c);
    rmSync(seeded, { recursive: true, force: true });
    if (!keep) qa.dispose();
  };
  try {
    const built = (await withClock(now, () => SCENARIOS[entry.scenario].build(ctx))) ?? {};
    Object.assign(built, (await withClock(now, async () => entry.prepare?.({ ...ctx, built }))) ?? {});
    built.ids ??= {};
    assertIdsExist(ctx.db, built.ids);
    const env2 = { ...env, ...built.env };
    cpSync(qa.home, seeded, { recursive: true });
    /** `extraEnv`: a variant's own server settings (the test double's short pairing deadline). */
    const serve = async (region, extraEnv = {}) => {
      if (server) await stop(server);
      rmSync(qa.home, { recursive: true, force: true });
      cpSync(seeded, qa.home, { recursive: true });
      const s = startServer(ctx, port, { ...env2, ...extraEnv }, region);
      server = s.server;
      const link = await s.link;
      return { base: `http://127.0.0.1:${port}`, token: /#token=([\w-]+)/.exec(link)[1], started: s.started };
    };
    return { ...ctx, built, serve, close };
  } catch (err) {
    await close();
    throw err;
  }
}

/** Routes the stubs; returns a check that throws when a stub never answered as named. */
async function addStubs(context, stubs = []) {
  const seen = stubs.map(() => 0);
  for (const [i, stub] of stubs.entries()) {
    await context.route(
      (url) => url.pathname.startsWith(stub.path),
      async (route) => {
        seen[i]++;
        if (stub.kind === "hold") return;
        if (stub.kind === "500" || seen[i] > 1) return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal error"}' });
        return route.continue();
      },
    );
  }
  return () => {
    for (const [i, stub] of stubs.entries()) {
      const needed = stub.kind === "500-after-load" ? 2 : 1;
      if (seen[i] < needed) throw new Error(`ui:shot: stub ${stub.kind} ${stub.path} answered ${seen[i]} request(s), needs ${needed}: the picture would show another state`);
    }
  };
}

/**
 * The `#id` section in `theme`, as `<id>-<theme>-mockup.png`,
 * and the content area of each of its windows (the window less its title bar or
 * browser bar) as `<id>-<theme>-window-<n>.png`; a section with no window
 * gives its content block (less its heading and caption) as
 * `<id>-<theme>-block.png`. Returns the windows' (or the block's) paths and sizes.
 */
async function captureMockup(browser, id, theme, out) {
  // 1440 x 1000: the widest and tallest window (1280 x 900) fits in view.
  const context = await browser.newContext({ viewport: { width: DESIGN_WIDTH, height: 1000 }, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    await page.goto(pathToFileURL(DESIGN).href, { waitUntil: "load" });
    await page.evaluate((t) => {
      const button = document.querySelector(`[data-t="${t}"]`);
      if (button) button.click();
      else document.documentElement.setAttribute("data-theme", t);
      // The document's sticky header would cover the top of the section.
      for (const el of document.querySelectorAll("body *")) if (!el.closest("section.mk") && ["sticky", "fixed"].includes(getComputedStyle(el).position)) el.style.position = "static";
    }, theme);
    await page.evaluate(() => document.fonts.ready);
    const section = join(out, `${id}-${theme}-mockup.png`);
    await page.locator(`#${id}`).screenshot({ path: section, animations: "disabled" });
    const count = await page.locator(`#${id} .win`).count();
    const windows = [];
    for (let i = 0; i < count; i++) {
      // In view, then clipped from the viewport: a full-page capture re-lays the page out and differs run to run.
      const b = await page.evaluate(([sid, n]) => {
        const win = document.querySelectorAll(`#${sid} .win`)[n];
        win.scrollIntoView({ block: "start" });
        const r = win.getBoundingClientRect();
        // The chrome: the title bar, or the browser's tab strip and address bar, at the top of the window.
        let top = r.top;
        for (const el of win.children) {
          if (!el.matches(".tb, .tabs, .bbar")) break;
          top = el.getBoundingClientRect().bottom;
        }
        return { x: r.left, y: top, width: r.width, height: r.bottom - top };
      }, [id, i]);
      const path = join(out, `${id}-${theme}-window-${i + 1}.png`);
      const clip = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
      await page.screenshot({ path, clip, animations: "disabled" });
      windows.push({ path, ...pngSize(readFileSync(path)) });
    }
    if (count === 0) {
      const measure = () =>
        page.evaluate((sid) => {
          const sec = document.getElementById(sid);
          const parts = [...sec.children].filter((el) => !el.matches("h2, .cap"));
          parts[0].scrollIntoView({ block: "start" });
          const r = sec.getBoundingClientRect();
          const cs = getComputedStyle(sec);
          const left = r.left + parseFloat(cs.paddingLeft);
          const top = parts[0].getBoundingClientRect().top;
          return { x: left, y: top, width: r.right - parseFloat(cs.paddingRight) - left, height: parts.at(-1).getBoundingClientRect().bottom - top };
        }, id);
      // The block in view whole: a taller viewport, same width, so nothing re-lays out across.
      // The last section cannot scroll to the top, so grow until the block's foot is in view.
      let b = await measure();
      for (let height = 1000; Math.ceil(b.y + b.height) > height; b = await measure()) {
        height = Math.ceil(b.y + b.height);
        await page.setViewportSize({ width: DESIGN_WIDTH, height });
      }
      // Two frames after a resize, so every tile of the taller view is painted.
      await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));
      const path = join(out, `${id}-${theme}-block.png`);
      const clip = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
      await page.screenshot({ path, clip, animations: "disabled" });
      windows.push({ path, block: true, ...pngSize(readFileSync(path)) });
    }
    return { section, windows };
  } finally {
    await context.close();
  }
}

/** Both pictures next to each other, captioned, as one PNG. */
async function sideBySide(browser, renderPath, mockupPath, caption, path) {
  // Small at first: the body then measures its content, not the window.
  const context = await browser.newContext({ viewport: { width: 100, height: 100 } });
  try {
    const page = await context.newPage();
    const img = (p) => `data:image/png;base64,${readFileSync(p).toString("base64")}`;
    await page.setContent(
      `<!doctype html><body style="margin:0;padding:16px;display:flex;gap:16px;align-items:flex-start;background:#7a7a80;font:13px sans-serif;color:#fff;width:max-content">` +
        `<figure style="margin:0"><figcaption>render</figcaption><img src="${img(renderPath)}"></figure>` +
        `<figure style="margin:0"><figcaption>${caption}</figcaption><img src="${img(mockupPath)}"></figure></body>`,
    );
    await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
    const size = await page.evaluate(() => {
      const r = document.body.getBoundingClientRect();
      return { width: Math.ceil(r.width), height: Math.ceil(r.height) };
    });
    await page.setViewportSize(size);
    // Two frames after the resize, so every tile is painted before the capture.
    await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));
    await page.screenshot({ path });
  } finally {
    await context.close();
  }
}

/**
 * The render size of one viewport and the mockup window it is compared with:
 * a viewport the size of the mockup window (or `window`) renders at that
 * window's content size; `block` renders at the design page's width, tall
 * enough for the mockup's block, and pairs with that block; any other
 * renders at its own size with no window.
 */
export function plan(viewport, win) {
  if (viewport === BLOCK) {
    if (!win?.block) throw new Error("ui:shot: viewport block, but the mockup section draws a window: use its size");
    return { size: { width: DESIGN_WIDTH, height: Math.max(VIEWPORTS.wide.height, win.height) }, win };
  }
  if (viewport === WINDOW) {
    if (!win) throw new Error("ui:shot: viewport window, but the mockup section draws no window");
    return { size: { width: win.width, height: win.height }, win };
  }
  const v = VIEWPORTS[viewport];
  if (win?.outer && win.outer.width === v.width && win.outer.height === v.height) return { size: { width: win.width, height: win.height }, win };
  return { size: v, win: undefined };
}

/** The page server's `--region`: the variant's, else the entry's, else FR; null starts it without one (the region then resolves as a person's would). */
function regionOf(entry, variant) {
  if (variant && "region" in variant) return variant.region;
  return "region" in entry ? entry.region : "FR";
}

/** One render of a page entry: opens it, runs its steps, captures the window. */
async function capturePage(browser, entry, run, { theme, size, variant, path, block }) {
  const context = await browser.newContext({ viewport: size, colorScheme: theme, reducedMotion: "reduce", timezoneId: TIME_ZONE, locale: "en-GB" });
  try {
    await context.clock.setFixedTime(SHOT_NOW);
    const checkStubs = await addStubs(context, variant?.stubs ?? entry.stubs);
    const srv = run.serve ? await run.serve(regionOf(entry, variant), variant?.env) : { started: performance.now() };
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e.message).split("\n")[0]));
    const route = entry.route ? fillRoute(entry.route, run.built.ids) : "";
    const hook = { page, base: srv.base, token: srv.token, route, ids: run.built.ids ?? {}, built: run.built, home: run.home, db: run.db, env: run.env, theme, size, variant: variant?.name };
    if (entry.open) await entry.open(hook);
    else if (entry.token === false) await page.goto(`${srv.base}/${route}`, { waitUntil: "load" });
    else await page.goto(`${srv.base}/#token=${srv.token}&view=${encodeURIComponent(route.replace(/^#\/?/, ""))}`, { waitUntil: "load" });
    if (entry.steps) await entry.steps(hook);
    await page.waitForTimeout(entry.settleMs ?? 800);
    await page.evaluate(() => document.fonts.ready);
    if (block) await page.locator(block).screenshot({ path, animations: "disabled", caret: "hide" });
    else await page.screenshot({ path, animations: "disabled", caret: "hide" });
    checkStubs();
    if (errors.length) throw new Error(`ui:shot: page error: ${errors.join("; ")}`);
    if (performance.now() - srv.started > SERVER_MINUTE_MS) throw new Error(`ui:shot: the page server ran over ${SERVER_MINUTE_MS / 1000} s before the picture; its clock may show another minute`);
  } finally {
    await context.close();
  }
}

/** The ids' renders, mockups and side-by-side pictures; returns the number of failed ids. */
async function shoot(browser, registry, wanted, args, out) {
  const port = args.port ?? DEFAULT_PORT;
  const themes = args.theme === "both" ? THEMES : [args.theme];
  const cacheDir = join(out, ".cache");
  mkdirSync(cacheDir, { recursive: true });
  const shared = { port, now: SHOT_NOW, cache: new Map(), cacheDir };
  let failed = 0;
  try {
    for (const id of wanted) {
      const entry = registry.find((e) => e.id === id);
      const mockups = {};
      for (const theme of themes) mockups[theme] = await captureMockup(browser, id, theme, out);
      if (!entry.ready && !args.force) {
        console.log(`${id}: not ready (mockup only) ${themes.map((t) => mockups[t].section).join(" ")}`);
        continue;
      }
      let run;
      try {
        if (entry.surface === "mac-native") {
          if (!entry.snapshot) throw new Error("ui:shot: no model snapshot for a Mac-native id");
          const path = join(out, `${id}-snapshot.txt`);
          writeFileSync(path, String(await entry.snapshot({ out })));
          console.log(`${id}: snapshot ${path}`);
          continue;
        }
        if (entry.scenario === "none" && !entry.open) throw new Error("ui:shot: nothing to open: the entry names no scenario and no open hook");
        run = entry.scenario === "none" ? { built: { ids: {} }, close: async () => {} } : await startScenario(entry, shared);
        const outer = designWindows(id);
        for (const variant of entry.variants ?? [undefined]) {
          const index = variant?.window ?? entry.window ?? 0;
          for (const [i, viewport] of viewportsOf(entry).entries()) {
            const name = [id, variant?.name, i > 0 ? viewport : undefined].filter(Boolean).join("-");
            for (const theme of themes) {
              const shot = mockups[theme].windows[index];
              const { size, win } = plan(viewport, shot && { ...shot, outer: outer[index] });
              const path = join(out, `${name}-${theme}.png`);
              const block = viewport === BLOCK ? entry.block : undefined;
              await capturePage(browser, entry, run, { theme, size, variant, path, block });
              if (!win) {
                console.log(`${id}: ${path} (no ${size.width}x${size.height} window in the mockup: compare by hand with ${mockups[theme].section})`);
                continue;
              }
              const got = pngSize(readFileSync(path));
              // A block pairs by width: its height is what its content takes.
              if (got.width !== win.width || (!win.block && got.height !== win.height)) throw new Error(`ui:shot: render ${got.width}x${got.height}, mockup ${win.block ? "block" : "window"} ${win.width}x${win.height}`);
              const side = join(out, `${name}-${theme}-side.png`);
              await sideBySide(browser, path, win.path, win.block ? "mockup content block, the section has no window" : `mockup window ${index + 1}, ${outer[index].chrome} left out`, side);
              console.log(`${id}: ${path} ${side}`);
            }
          }
        }
      } catch (err) {
        failed++;
        console.log(`${id}: FAIL ${err.message.split("\n")[0]}`);
      } finally {
        await run?.close(args.keep);
        if (run?.home && args.keep) console.log(`${id}: kept home ${run.home}`);
      }
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
  return failed;
}

async function main() {
  // Seeds written in this process (local hours of the ui-seed mix) read the same zone as the pages.
  process.env.TZ = TIME_ZONE;
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.log(err.message);
    process.exit(2);
  }
  const registry = await loadRegistry();
  const all = registry.map((e) => e.id);
  if (args.list) {
    for (const e of registry) console.log(`${e.id}  ${e.group}  ${e.surface}  ${e.scenario}  ${e.route ?? "-"}  ${viewportsOf(e).join("+")}  ${e.ready ? "ready" : "not ready"}`);
    console.log(`${registry.length} ids`);
    return;
  }
  const wanted = args.ids.includes("all") ? all : args.ids;
  const unknown = wanted.filter((id) => !all.includes(id));
  if (wanted.length === 0 || unknown.length > 0) {
    console.log(`${unknown.length ? `ui:shot: unknown id ${unknown.join(", ")}` : "ui:shot: name one or more ids, or all"}. Ids:\n${all.join("\n")}`);
    process.exit(2);
  }
  let out;
  try {
    out = resolveOut(args.out);
  } catch (err) {
    console.log(err.message);
    process.exit(2);
  }
  mkdirSync(out, { recursive: true });

  const before = snapshotRealState();
  const { chromium } = await import("playwright-core");
  // Software raster, sRGB, greyscale text: the same pixels on every run.
  const flags = { args: ["--disable-gpu", "--force-color-profile=srgb", "--disable-lcd-text", "--font-render-hinting=none"] };
  const browser = await chromium.launch(process.env.TIDEGAP_CHROME_PATH ? { ...flags, executablePath: process.env.TIDEGAP_CHROME_PATH } : { ...flags, channel: "chrome" });
  let failed;
  try {
    failed = await shoot(browser, registry, wanted, args, out);
  } finally {
    await browser.close();
  }
  const changed = compareProof(before, snapshotRealState()).filter((p) => p.status === "changed");
  for (const p of changed) console.log(`ui:shot: FAIL isolation: the real ${p.item} changed during the run`);
  console.log(`ui:shot: ${wanted.length} ids, ${failed} failed, real state ${changed.length ? "CHANGED" : "unchanged"}, pictures in ${out}`);
  process.exit(failed || changed.length ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
